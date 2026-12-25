// Field mode: the simple app for soldiers. Two pages:
//   Send:   what to send, which speed, one big button (plays through the speaker for real),
//           then "the receiver asked for N more".
//   Listen: one big button; messages appear by themselves, kept on the device.
// Development mode (the lab) is the rest of the app; both share the modem, the speaker
// playback, the microphone monitor and the receiver worker, which app.js passes in.
import { SR, PROFILES, PROFILE_LIST, M_CHOICES, withTones, levelOf } from '../modem/profiles.js';
import { modulate } from '../modem/modulator.js';
import { encodeMessage, toFrames, moreFrames, repairCount } from '../modem/message.js';
import { buildEditor, renderContent } from './editor.js';

const $ = (id) => document.getElementById(id);
const KEY = { draft: 'sheteh.field.draft', profile: 'sheteh.field.profile', tones: 'sheteh.field.tones', channel: 'sheteh.field.channel', turbo: 'sheteh.field.turboByChannel', inbox: 'sheteh.field.inbox' };
const INBOX_MAX = 30;
const WHEN = {
  robust: 'קשר חלש או רועש',
  normal: 'מומלץ ברוב המקרים',
  fast: 'קשר טוב',
  turbo: 'קשר חזק בלבד',
};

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
  let profileId = PROFILE_LIST.some((p) => p.id === load(KEY.profile, 'normal')) ? load(KEY.profile, 'normal') : 'normal';
  const tones = load(KEY.tones, {}); // chosen number of FSK frequencies per speed: { normal: 16 }
  // Turbo: the level that works is remembered per radio channel (noise and interference differ
  // between channels). Kept on this device only, never sent: { 3: { level: 1, lowered: true } }
  let channel = Math.min(10, Math.max(1, Math.round(+load(KEY.channel, 1)) || 1));
  const turboBy = load(KEY.turbo, {});
  const chosen = (id) => withTones(id, id === 'turbo' ? turboBy[channel]?.level : tones[id]);
  $('fChannel').innerHTML = Array.from({ length: 10 }, (_, i) => `<option value="${i + 1}">${i + 1}</option>`).join('');
  $('fChannel').value = channel;
  $('fChannel').onchange = (e) => {
    channel = +e.target.value;
    store(KEY.channel, channel);
    renderProfiles();
  };
  /** The receiver had to ask for more on this channel: next Turbo message there goes one level safer. */
  function lowerTurbo(t) {
    if (t.profile.base !== 'turbo' || t.lowered) return;
    t.lowered = true;
    const i = M_CHOICES.turbo.indexOf(levelOf(t.profile));
    if (i > 0) turboBy[t.channel] = { level: M_CHOICES.turbo[i - 1], lowered: true };
    store(KEY.turbo, turboBy);
    renderProfiles();
  }
  let enc = null; // { bytes } or { error }
  let tx = null; // the message being sent: { msgId, frames, profile, bytes, nextRow, playing }
  let txTimer = 0;
  let encTimer = 0;
  let moreN = 2;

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
    renderProfiles();
    renderSend();
  }

  /** Air time for this message with this profile, the same way the modulator lays it out. */
  function airSec(p, bytes) {
    const k = Math.max(1, Math.ceil(bytes.length / p.payload));
    const n = k + repairCount(k, settings().repair);
    return settings().warmupMs / 1000 + n * p.frameSec + 0.1;
  }

  function renderProfiles() {
    $('fProfiles').innerHTML = PROFILE_LIST.map(({ id }) => {
      const p = chosen(id);
      const big = enc?.bytes && enc.bytes.length > p.maxBytes;
      const t = enc?.bytes ? (big ? 'גדול מדי' : 'כ-' + fmtSec(airSec(p, enc.bytes))) : '';
      return `<button class="fprof ${id === profileId ? 'active' : ''}" data-id="${id}" ${big ? 'disabled' : ''} aria-pressed="${id === profileId}">
        <b>${PROFILES[id].name}</b><span>${WHEN[id] ?? ''}</span><em>${t}</em></button>`;
    }).join('');
    renderTones();
  }
  $('fProfiles').onclick = (e) => {
    const b = e.target.closest('.fprof');
    if (!b || b.disabled) return;
    profileId = b.dataset.id;
    store(KEY.profile, profileId);
    renderProfiles();
  };

  /** Slider: how many frequencies each FSK tone is chosen from, for the selected speed. */
  function renderTones() {
    const list = M_CHOICES[profileId];
    const el = $('fTones');
    const turbo = profileId === 'turbo';
    $('fChannelBox').hidden = !turbo;
    $('fTonesName').textContent = turbo ? 'עוצמת טורבו:' : 'מספר התדרים (FSK):';
    const p = chosen(profileId);
    const def = levelOf(PROFILES[profileId]);
    const v = levelOf(p);
    el.max = list.length - 1;
    el.value = list.indexOf(v);
    const word = turbo ? { 1: 'עמיד', 2: 'רגיל', 4: 'מוגבר' }[v] : v;
    el.setAttribute('aria-valuetext', turbo ? word : `${v} תדרים`);
    $('fTonesN').textContent = word;
    if (turbo) {
      $('fTonesHint').textContent = turboBy[channel]?.lowered ? `הורד אוטומטית: המקבל ביקש עוד מסגרות בערוץ ${channel}. אפשר להעלות חזרה.`
        : v === def ? `✔ מומלץ להתחלה. הבחירה נשמרת לערוץ ${channel}.`
          : v > def ? `המהיר ביותר, רק לקשר נקי מאוד. נשמר לערוץ ${channel}.`
            : `איטי יותר, אבל עמיד יותר לרעש. נשמר לערוץ ${channel}.`;
      return;
    }
    $('fTonesHint').textContent = v === def ? '✔ מומלץ למהירות הזאת'
      : v > def ? 'מהיר יותר, אבל רגיש יותר להדים. אם ההודעה לא עוברת, החזירו.'
        : 'איטי יותר, אבל עמיד יותר להדים.';
  }
  $('fTones').oninput = (e) => {
    const list = M_CHOICES[profileId];
    const v = list[+e.target.value];
    if (profileId === 'turbo') {
      turboBy[channel] = { level: v };
      store(KEY.turbo, turboBy);
    } else {
      tones[profileId] = v;
      store(KEY.tones, tones);
    }
    renderProfiles();
  };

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
    $('fMoreN').textContent = moreN;
    if (!playing && !tx) setTxStatus('idle', enc?.error ?? '');
  }

  function transmit(list) {
    const { samples } = modulate(tx.profile, list, { warmupMs: settings().warmupMs });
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
    const profile = chosen(profileId);
    if (enc.bytes.length > profile.maxBytes) {
      setTxStatus('bad', `ההודעה גדולה מדי ל${profile.name}. בחרו מהירות אחרת או קצרו אותה.`);
      return;
    }
    const msgId = (Math.random() * 0xffff) | 0;
    const frames = toFrames(enc.bytes, msgId, profile, settings().repair);
    tx = { msgId, frames, profile, bytes: enc.bytes, nextRow: frames.length, playing: false, channel };
    transmit(frames);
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
    if (d) {
      moreN = Math.max(1, Math.min(50, moreN + +d.dataset.d));
      renderSend();
    }
  });
  $('fMoreBtn').onclick = () => {
    if (!tx || tx.playing) return;
    if (!monitor.running) audioSession('playback');
    ac().resume();
    const list = moreFrames(tx.bytes, tx.msgId, tx.profile, tx.nextRow, moreN, tx.frames);
    tx.nextRow += list.length;
    lowerTurbo(tx);
    transmit(list);
  };
  $('fAgain').onclick = () => {
    if (!tx || tx.playing) return;
    if (!monitor.running) audioSession('playback');
    ac().resume();
    transmit(tx.frames);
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
        setRxStatus('part', `⚠ השידור נגמר, ו${st.need === 1 ? 'חסרה עוד מסגרת אחת' : `חסרות עוד ${st.need} מסגרות`}`);
        $('fAsk').hidden = false;
        $('fAsk').innerHTML = `אמרו לשולח בקשר: <b>"קוד ${msgCode(st.msgId)}, תשלח עוד ${st.ask}"</b>`;
      } else {
        setRxStatus('busy', `📥 קולט הודעה ${code}… ${st.received} מתוך ${st.count}`);
      }
    } else if (lastMsg && performance.now() - lastMsg.t < 10000) {
      setRxStatus(lastMsg.ok ? 'ok' : 'bad', lastMsg.ok ? `✔ התקבלה הודעה <span class="code">${lastMsg.code}</span>` : '✖ הודעה הגיעה פגומה. בקשו לשלוח שוב.');
    } else if (st.hearing) {
      setRxStatus('busy', '👂 שומע שידור…');
    } else {
      setRxStatus('idle', '🎙 מאזין. ממתין לשידור…');
    }
    const current = st.profile?.base ?? PROFILES[inbox[0]?.profile]?.base;
    showRec($('fRec'), st.link?.rec, { current: st.link?.rec && current, receiver: true });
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

  renderProfiles();
  renderInbox();
  onRxStatus(receiver.status());
  encode();

  return { onRxStatus, onRxMessage, onMonitorState };
}
