// Field mode: the simple app for soldiers. Two pages:
//   Send:   what to send, radio channel, normal (OFDM) or very weak (FSK) reception with
//           a speed, one big button (plays through the speaker for real), then "the receiver asked for N more".
//   Listen: one big button; messages appear by themselves, kept on the device.
// Development mode (the lab) is the rest of the app; both share the modem, the speaker
// playback, the microphone monitor and the receiver worker, which app.js passes in.
import { SR, MODES, DEFAULT, speed, speedsOf } from '../modem/profiles.js';
import { modulate } from '../modem/modulator.js';
import { encodeMessage, toFrames, moreFrames, sizeOf } from '../modem/message.js';
import { buildEditor, renderContent } from './editor.js';

const $ = (id) => document.getElementById(id);
const KEY = { draft: 'sheteh.field.draft', channel: 'sheteh.field.channel', speeds: 'sheteh.field.speeds', inbox: 'sheteh.field.inbox' };
const INBOX_MAX = 30;
const CHANNELS = 10; // the radio's presets
const WHEN = { ofdm: 'ברוב המקרים', fsk: 'איטי, הכי עמיד לרעש' };

const load = (k, def) => {
  try {
    return JSON.parse(localStorage.getItem(k)) ?? def;
  } catch {
    return def;
  }
};
const store = (k, v) => {
  try {
    localStorage.setItem(k, JSON.stringify(v));
  } catch { /* storage full or blocked: the app still works, it just forgets */ }
};

const fmtSec = (s) => (s < 90 ? `${Math.max(1, Math.round(s))} שנ׳` : `${(s / 60).toFixed(1)} דק׳`);

// ---------------------------------------------------------------------------
// Keep the screen on while sending or listening: a locked phone stops the page.
// ---------------------------------------------------------------------------
const awakeFor = new Set();
let lock = null;
async function awake(reason, on) {
  if (on) awakeFor.add(reason);
  else awakeFor.delete(reason);
  try {
    if (awakeFor.size && !lock && navigator.wakeLock && document.visibilityState === 'visible') {
      lock = await navigator.wakeLock.request('screen');
      lock.addEventListener('release', () => (lock = null));
    } else if (!awakeFor.size && lock) {
      await lock.release();
      lock = null;
    }
  } catch { /* not supported or refused: the hint on screen still says to keep it on */ }
}
document.addEventListener('visibilitychange', () => awakeFor.size && awake([...awakeFor][0], true));

/** iPhone: Web Audio is silent when the ring switch is on silent, unless the page plays as "playback". */
function audioSession(type) {
  try {
    if (navigator.audioSession) navigator.audioSession.type = type;
  } catch { /* older Safari */ }
}

// Stored messages hold file bytes as base64.
function toStored(c) {
  if (c?.type !== 'file') return c;
  if (c.data.length > 48 * 1024) return null; // too big to keep on the device
  let s = '';
  for (let i = 0; i < c.data.length; i += 0x8000) s += String.fromCharCode(...c.data.subarray(i, i + 0x8000));
  return { type: 'file', name: c.name, b64: btoa(s) };
}
function fromStored(c) {
  if (c?.type !== 'file' || !c.b64) return c;
  const s = atob(c.b64);
  return { type: 'file', name: c.name, data: Uint8Array.from(s, (ch) => ch.charCodeAt(0)) };
}
function asText(c) {
  if (c.type === 'text') return c.text;
  if (c.type === 'sicklist') return ['מ.א\tשם\tסטטוס\tהערה', ...c.rows.map((r) => [r.pn, r.name, r.status, r.note].join('\t'))].join('\n');
  return null;
}

export function initField({ play, stopPlayback, ac, monitor, receiver, settings, micErrorHtml, showRec, msgCode }) {
  // -------------------------------------------------------------------------
  // Send
  // -------------------------------------------------------------------------
  // The speed that works is remembered per radio channel, because noise and interference differ
  // from channel to channel. Kept on this device, never sent:
  //   { 3: { kind: 'ofdm', fsk: 1, ofdm: 4, lowered: false } }
  // Each mode keeps its own speed, so switching back and forth does not lose it.
  let channel = Math.min(CHANNELS, Math.max(1, Math.round(+load(KEY.channel, 1)) || 1));
  const speeds = load(KEY.speeds, {});
  function setting() {
    const s = speeds[channel] ?? {};
    const old = s.step && speed(s.step); // earlier versions kept one number, 1-10
    return { kind: DEFAULT.kind, fsk: 1, ofdm: DEFAULT.level, lowered: false, ...(old ? { kind: old.kind, [old.kind]: old.level, lowered: !!s.lowered } : s) };
  }
  const chosen = (kind = setting().kind) => speedsOf(kind)[setting()[kind] - 1];
  function choose(change) {
    speeds[channel] = { ...setting(), lowered: false, ...change };
    store(KEY.speeds, speeds);
    renderSpeed();
  }
  $('fChannel').innerHTML = Array.from({ length: CHANNELS }, (_, i) => `<option>${i + 1}</option>`).join('');
  $('fChannel').value = channel;
  $('fChannel').onchange = (e) => {
    channel = +e.target.value;
    store(KEY.channel, channel);
    renderSpeed();
  };
  let enc = null; // { bytes } or { error }
  let tx = null; // the message being sent: { msgId, bytes, profile, next, slowed, playing }
  let txTimer = 0;
  let encTimer = 0;

  const editor = buildEditor($('fEditor'), () => {
    clearTimeout(encTimer);
    encTimer = setTimeout(encode, 150);
  }, { sample: false, storageKey: KEY.draft });

  async function encode() {
    const why = editor.emptyReason();
    if (why) enc = { error: why, empty: true };
    else {
      try {
        enc = { bytes: (await encodeMessage(editor.content())).bytes };
      } catch (e) {
        enc = { error: 'לא ניתן לקודד את ההודעה: ' + e.message };
      }
    }
    const bad = editor.badRows();
    $('fWarn').hidden = !bad.length;
    $('fWarn').textContent = bad.length ? `⚠ מספר אישי חייב להיות 7 ספרות (שורה ${bad.join(', ')}). אחרת הוא יגיע שגוי.` : '';
    renderSpeed();
    renderSend();
  }

  const airSec = (p, bytes) => settings().warmupMs / 1000 + sizeOf(bytes, p, settings().repair).frames * p.frameSec + 0.1;

  function renderSpeed() {
    const { lowered } = setting();
    const now = chosen(), levels = speedsOf(now.kind).length;
    $('fModes').innerHTML = [MODES.ofdm, MODES.fsk].map(({ kind, name, title }) => {
      const p = chosen(kind), on = p === now;
      const big = enc?.bytes?.length > p.maxBytes;
      const time = !enc?.bytes ? '' : big ? 'גדול מדי' : 'כ-' + fmtSec(airSec(p, enc.bytes));
      return `<button class="fmode ${on ? 'active' : ''}" data-kind="${kind}" ${big && !on ? 'disabled' : ''} aria-pressed="${on}">
        <b>${title}</b><span class="fmode-name" dir="ltr">${name}</span><span>${WHEN[kind]}</span><em>${time}</em></button>`;
    }).join('');
    $('fSpeed').max = levels;
    $('fSpeed').value = now.level;
    $('fSpeed').setAttribute('aria-valuetext', now.title);
    $('fSpeedN').textContent = now.level;
    $('fSpeedMax').textContent = `${levels}: מהיר`;
    $('fSpeedHint').innerHTML = `<b>${Math.round(now.netBps).toLocaleString('he-IL')} ביט בשנייה.</b> `
      + (lowered ? `הורד בשלב אחד, כי המקבל ביקש עוד בערוץ ${channel}. אפשר להעלות חזרה.`
        : now === DEFAULT ? 'מומלץ להתחלה. אחרי ההודעה הראשונה, הטלפון המקבל יגיד לאיזו מהירות לעבור.'
          : now.note);
  }
  $('fModes').onclick = (e) => {
    const b = e.target.closest('.fmode');
    if (b && !b.disabled && !b.classList.contains('active')) choose({ kind: b.dataset.kind });
  };
  $('fSpeed').oninput = (e) => choose({ [setting().kind]: +e.target.value });

  function setTxStatus(kind, html) {
    const el = $('fTxStatus');
    el.className = 'status ' + kind;
    el.innerHTML = html;
  }

  function renderSend() {
    const playing = !!tx?.playing;
    $('fSend').disabled = playing;
    $('fStop').hidden = !playing;
    $('fTxBar').hidden = !playing;
    $('fMore').hidden = !tx || playing;
    if (tx) $('fCode').textContent = msgCode(tx.msgId);
    if (!playing && !tx) setTxStatus('idle', enc?.error ?? '');
  }

  function transmit(frames) {
    const { samples } = modulate(tx.profile, frames, { warmupMs: settings().warmupMs });
    const dur = samples.length / SR;
    tx.playing = true;
    awake('tx', true);
    play(samples, { track: false, onEnd: done });
    const t0 = performance.now();
    const tick = () => {
      const t = Math.min(dur, (performance.now() - t0) / 1000);
      $('fTxBar').firstElementChild.style.width = `${(100 * t) / dur}%`;
      setTxStatus('busy', `🔊 משדר… עוד ${Math.ceil(dur - t)} שנ׳. <b>לא לשחרר PTT</b>`);
    };
    clearInterval(txTimer);
    txTimer = setInterval(tick, 200);
    tick();
    renderSend();
  }
  function done() {
    clearInterval(txTimer);
    if (!tx?.playing) return;
    tx.playing = false;
    awake('tx', false);
    if (!monitor.running) audioSession('auto');
    setTxStatus('ok', '✔ נשלח. אפשר לשחרר PTT.');
    renderSend();
  }

  const newId = () => (Math.random() * 0xffff) | 0;
  function start(bytes, profile, msgId) {
    const frames = toFrames(bytes, msgId, profile, settings().repair);
    tx = { msgId, bytes, profile, next: frames.length * profile.blocks, slowed: false };
    transmit(frames);
  }

  $('fSend').onclick = async () => {
    if (tx?.playing) return;
    // Start the audio inside the tap itself: iPhone allows sound only from a user action.
    if (!monitor.running) audioSession('playback');
    ac().resume();
    clearTimeout(encTimer);
    await encode();
    if (!enc?.bytes) {
      setTxStatus('bad', enc?.error || 'אין מה לשלוח');
      return;
    }
    const profile = chosen();
    if (enc.bytes.length > profile.maxBytes) {
      setTxStatus('bad', `ההודעה גדולה מדי. ${profile.kind === 'fsk' ? 'עברו לקליטה רגילה או קצרו אותה.' : 'קצרו אותה.'}`);
      return;
    }
    start(enc.bytes, profile, newId());
  };
  $('fStop').onclick = () => {
    stopPlayback();
    clearInterval(txTimer);
    if (tx) tx.playing = false;
    awake('tx', false);
    setTxStatus('bad', '■ השידור נעצר באמצע. המקבל כנראה לא קיבל הכול.');
    renderSend();
  };
  $('fMore').addEventListener('click', (e) => {
    const d = e.target.closest('[data-d]');
    if (d) $('fMoreN').value = Math.max(1, (parseInt($('fMoreN').value, 10) || 0) + +d.dataset.d);
  });
  $('fMoreBtn').onclick = () => {
    const n = parseInt($('fMoreN').value, 10);
    if (!tx || tx.playing || !(n > 0)) return;
    if (!monitor.running) audioSession('playback');
    ac().resume();
    // Parts were lost, so this speed is too much for the channel: one step down, once per message.
    // Only within the mode: very weak reception is far slower, so it is the user's choice.
    const { kind, level } = tx.profile;
    if (!tx.slowed && chosen() === tx.profile && level > 1) choose({ [kind]: level - 1, lowered: true });
    tx.slowed = true;
    // Parts of one message must all be of one size, which the two modes do not share.
    if (chosen().block === tx.profile.block) tx.profile = chosen();
    const frames = moreFrames(tx.bytes, tx.msgId, tx.profile, tx.next, n);
    tx.next += frames.length * tx.profile.blocks;
    transmit(frames);
  };
  $('fAgain').onclick = () => {
    if (!tx || tx.playing) return;
    if (!monitor.running) audioSession('playback');
    ac().resume();
    const profile = tx.bytes.length > chosen().maxBytes ? tx.profile : chosen();
    start(tx.bytes, profile, profile.block === tx.profile.block ? tx.msgId : newId());
  };

  // -------------------------------------------------------------------------
  // Listen
  // -------------------------------------------------------------------------
  const inbox = load(KEY.inbox, []).map((m) => ({ ...m, content: fromStored(m.content) }));
  let lastMsg = null; // { ok, code, t } for a few seconds of "received" on the status line
  let levelTimer = 0;

  function saveInbox() {
    store(KEY.inbox, inbox.filter((m) => m.ok && m.content).slice(0, INBOX_MAX).map((m) => ({ ...m, content: toStored(m.content) })).filter((m) => m.content));
  }

  function when(iso) {
    const d = new Date(iso);
    const today = d.toDateString() === new Date().toDateString();
    return today ? d.toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' })
      : d.toLocaleString('he-IL', { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  function renderInbox() {
    $('fInboxCard').hidden = !inbox.length;
    $('fInbox').innerHTML = inbox.map((m, i) => `
      <div class="fmsg ${i === 0 && m.fresh ? 'new' : ''} ${m.ok ? '' : 'failed'}">
        <div class="fmsg-head">
          <b>${m.ok ? '✔ התקבלה' : '✖ הגיעה פגומה'}</b>
          <span>${when(m.at)}</span>
          <span>קוד <span class="code">${msgCode(m.msgId)}</span></span>
          ${m.ok && asText(m.content) != null ? `<button class="small" data-copy="${i}">העתק</button>` : ''}
        </div>
        ${m.ok ? renderContent(m.content) : '<div class="missing">בקשו מהשולח לשלוח שוב.</div>'}
      </div>`).join('');
  }
  $('fInbox').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-copy]');
    if (!b) return;
    const text = asText(inbox[+b.dataset.copy].content);
    try {
      await navigator.clipboard.writeText(text);
      b.textContent = '✔ הועתק';
    } catch {
      b.textContent = 'לא ניתן להעתיק';
    }
    setTimeout(() => (b.textContent = 'העתק'), 1500);
  });
  $('fClear').onclick = () => {
    if (!confirm('למחוק את כל ההודעות שהתקבלו מהטלפון?')) return;
    inbox.length = 0;
    saveInbox();
    renderInbox();
  };

  function setRxStatus(kind, html) {
    const el = $('fRxStatus');
    el.className = 'status ' + kind;
    el.innerHTML = html;
  }

  function onRxStatus(st) {
    const on = monitor.running;
    $('fListen').textContent = on ? '■ הפסק להאזין' : '🎙 התחל להאזין';
    $('fListen').classList.toggle('listening', on);
    $('fLevel').hidden = !on;
    $('fAsk').hidden = true;
    $('fRxBar').hidden = true;
    if (!on) {
      setRxStatus('idle', 'לחצו "התחל להאזין" לפני שהשולח משדר');
      showRec($('fRec'), null);
      return;
    }
    if (st.receiving) {
      const code = `<span class="code">${msgCode(st.msgId)}</span>`;
      $('fRxBar').hidden = false;
      $('fRxBar').firstElementChild.style.width = `${Math.min(100, (100 * st.received) / st.count)}%`;
      if (st.idleSec > 2.5 && !st.hearing) {
        setRxStatus('part', `⚠ השידור נגמר, ו${st.need === 1 ? 'חסר עוד חלק אחד' : `חסרים עוד ${st.need} חלקים`}`);
        $('fAsk').hidden = false;
        $('fAsk').innerHTML = `אמרו לשולח בקשר: <b>"קוד ${msgCode(st.msgId)}, תשלח עוד ${st.ask}"</b>`;
      } else {
        setRxStatus('busy', `📥 קולט הודעה ${code}… ${st.received} מתוך ${st.count}`);
      }
    } else if (lastMsg && performance.now() - lastMsg.t < 10000) {
      setRxStatus(lastMsg.ok ? 'ok' : 'bad', lastMsg.ok ? `✔ התקבלה הודעה <span class="code">${lastMsg.code}</span>` : '✖ הודעה הגיעה פגומה. בקשו לשלוח שוב.');
    } else if (st.hearing) {
      setRxStatus('busy', '👂 שומע שידור…');
    } else if (st.link?.lost === 1) {
      setRxStatus('part', `⚠ נשמע שידור (${speed(st.link.step).title}), אבל אי אפשר היה לפענח אותו`);
    } else {
      setRxStatus('idle', '🎙 מאזין. ממתין לשידור…');
    }
    showRec($('fRec'), st.link, { receiver: true });
  }

  function renderLevel() {
    const lv = monitor.level();
    if (!lv) return;
    const pct = Math.max(0, Math.min(100, ((lv.rms + 60) / 60) * 100));
    const [cls, word] = lv.peak > -0.5 ? ['bad', 'חזק מדי'] : lv.rms < -50 ? ['dim', 'שקט'] : ['ok', 'שומע'];
    const bar = $('fLevel').querySelector('i');
    bar.style.width = pct + '%';
    bar.className = cls;
    $('fLevelTxt').textContent = word;
  }

  $('fListen').onclick = async () => {
    if (monitor.running) {
      monitor.stop();
      awake('rx', false);
      return;
    }
    receiver.reset();
    try {
      await monitor.start(ac());
      awake('rx', true);
    } catch (e) {
      setRxStatus('bad', micErrorHtml(e));
    }
  };

  function onMonitorState() {
    clearInterval(levelTimer);
    if (monitor.running) levelTimer = setInterval(renderLevel, 120);
    else awake('rx', false);
    onRxStatus(receiver.status());
  }

  function onRxMessage(m) {
    const entry = { msgId: m.msgId, at: (m.at ?? new Date()).toISOString(), profile: m.profile?.id, ok: !!m.content, content: m.content, fresh: true };
    inbox.forEach((x) => (x.fresh = false));
    inbox.unshift(entry);
    if (inbox.length > INBOX_MAX) inbox.length = INBOX_MAX;
    lastMsg = { ok: entry.ok, code: msgCode(m.msgId), t: performance.now() };
    if (entry.ok && navigator.userActivation?.hasBeenActive !== false) navigator.vibrate?.(200); // Android only
    saveInbox();
    renderInbox();
    onRxStatus(receiver.status());
  }

  renderSpeed();
  renderInbox();
  onRxStatus(receiver.status());
  encode();

  return { onRxStatus, onRxMessage, onMonitorState };
}
