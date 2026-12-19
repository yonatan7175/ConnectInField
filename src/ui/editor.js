// Message editor: sick list (structured), free text, or a small file.
import { STATUSES } from '../modem/message.js';

const FIRST = ['נועם', 'איתי', 'יונתן', 'דניאל', 'אורי', 'עומר', 'אלון', 'רועי', 'תמר', 'נוי', 'שירה', 'מאיה', 'עידו', 'אביב', 'יובל', 'גיל', 'דור', 'אריאל', 'רון', 'עמית'];
const LAST = ['כהן', 'לוי', 'מזרחי', 'פרץ', 'ביטון', 'אברהם', 'פרידמן', 'אזולאי', 'דהן', 'שפירא', 'גולן', 'אוחנה', 'בן דוד', 'חדד', 'קליין'];
const NOTES = ['', '', '', 'חום 38.5', 'נקע בקרסול', 'שפעת', 'יום ב׳', 'בדיקות דם', 'כאב גב'];

const pick = (a) => a[Math.floor(Math.random() * a.length)];

export function randomRows(n) {
  return Array.from({ length: n }, () => ({
    pn: String(5000000 + Math.floor(Math.random() * 4999999)),
    name: `${pick(FIRST)} ${pick(LAST)}`,
    status: pick(STATUSES.slice(0, 4)),
    note: pick(NOTES),
  }));
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const emptyRow = () => ({ pn: '', name: '', status: STATUSES[0], note: '' });
const blankRow = (r) => !String(r.pn).trim() && !String(r.name).trim() && !String(r.note).trim();

/**
 * sample: start with made-up example data (development). Without it the editor starts empty,
 * and with storageKey it keeps the draft on the device, so a reload or a locked phone
 * does not lose what was typed.
 */
export function buildEditor(root, onChange, { sample = true, storageKey = null } = {}) {
  const state = sample ? {
    tab: 'sicklist',
    rows: randomRows(12),
    text: 'מגד, דוח בוקר פלוגה ב׳: 92 נוכחים, 6 חולים, 2 בבית חולים. אין אירועים חריגים.',
    file: null,
  } : { tab: 'sicklist', rows: [emptyRow()], text: '', file: null };
  if (storageKey) {
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey) || 'null');
      if (saved) Object.assign(state, { tab: saved.tab ?? state.tab, rows: saved.rows ?? state.rows, text: saved.text ?? state.text });
    } catch { /* corrupt draft: start empty */ }
  }
  const save = () => {
    if (!storageKey) return;
    try {
      localStorage.setItem(storageKey, JSON.stringify({ tab: state.tab, rows: state.rows, text: state.text }));
    } catch { /* storage full or blocked: keep working without it */ }
  };

  root.innerHTML = `
    <div class="tabs" role="tablist">
      <button data-tab="sicklist">דוח חולים</button>
      <button data-tab="text">טקסט</button>
      <button data-tab="file">קובץ</button>
    </div>
    <div class="tab-body" data-body="sicklist">
      <div class="sl-actions">
        <button class="small" data-act="add">+ שורה</button>
        ${sample ? '<button class="small" data-act="rand">30 לדוגמה</button>' : ''}
        <button class="small" data-act="clear">ניקוי</button>
      </div>
      <div class="sl-wrap"><table class="sl"><thead><tr><th>מ.א</th><th>שם</th><th>סטטוס</th><th>הערה</th><th></th></tr></thead><tbody></tbody></table></div>
    </div>
    <div class="tab-body" data-body="text"><textarea dir="auto" rows="5" placeholder="כתבו כאן את ההודעה"></textarea></div>
    <div class="tab-body" data-body="file">
      <input type="file">
      <div class="hint">קבצים קטנים בלבד: עד 255 מסגרות (כ-12KB במהיר ורגיל, פחות בחסין), וקובץ גדול לוקח דקות של שידור.</div>
      <div class="file-info"></div>
    </div>`;

  const tbody = root.querySelector('tbody');
  const textarea = root.querySelector('textarea');
  textarea.value = state.text;

  const emit = () => {
    save();
    onChange(api.content());
  };

  function renderRows() {
    const opts = (sel) => STATUSES.map((s) => `<option ${s === sel ? 'selected' : ''}>${s}</option>`).join('');
    tbody.innerHTML = state.rows.map((r, i) => `
      <tr data-i="${i}">
        <td><input data-f="pn" value="${esc(r.pn)}" maxlength="7" inputmode="numeric" pattern="[0-9]{7}" placeholder="7 ספרות" title="מספר אישי: 7 ספרות" class="pn"></td>
        <td><input data-f="name" value="${esc(r.name)}" dir="rtl" placeholder="שם"></td>
        <td><select data-f="status" dir="rtl">${opts(r.status)}</select></td>
        <td><input data-f="note" value="${esc(r.note)}" dir="rtl" placeholder="הערה"></td>
        <td><button class="x" title="מחיקה">×</button></td>
      </tr>`).join('');
  }

  tbody.addEventListener('input', (e) => {
    const tr = e.target.closest('tr');
    const f = e.target.dataset.f;
    if (!tr || !f) return;
    state.rows[+tr.dataset.i][f] = e.target.value;
    emit();
  });
  tbody.addEventListener('click', (e) => {
    if (!e.target.classList.contains('x')) return;
    state.rows.splice(+e.target.closest('tr').dataset.i, 1);
    renderRows();
    emit();
  });
  root.querySelector('.sl-actions').addEventListener('click', (e) => {
    const act = e.target.dataset.act;
    if (act === 'add') state.rows.push(sample ? randomRows(1)[0] : emptyRow());
    if (act === 'rand') state.rows = randomRows(30);
    if (act === 'clear') {
      if (!sample && state.rows.some((r) => !blankRow(r)) && !confirm('למחוק את כל השורות?')) return;
      state.rows = sample ? [] : [emptyRow()];
    }
    if (act) {
      renderRows();
      if (act === 'add' && !sample) tbody.querySelector('tr:last-child input')?.focus();
      emit();
    }
  });
  textarea.addEventListener('input', () => {
    state.text = textarea.value;
    emit();
  });
  root.querySelector('input[type=file]').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    state.file = { name: f.name, data: new Uint8Array(await f.arrayBuffer()) };
    root.querySelector('.file-info').textContent = `${f.name}: ${f.size} B`;
    emit();
  });
  root.querySelector('.tabs').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    setTab(b.dataset.tab);
    emit();
  });

  function setTab(t) {
    state.tab = t;
    root.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === t));
    root.querySelectorAll('.tab-body').forEach((d) => (d.hidden = d.dataset.body !== t));
  }

  const api = {
    content() {
      if (state.tab === 'text') return { type: 'text', text: state.text };
      if (state.tab === 'file') return state.file ? { type: 'file', ...state.file } : { type: 'text', text: '(לא נבחר קובץ)' };
      // Empty rows are left out: they would arrive as a soldier with no name and no number.
      return { type: 'sicklist', rows: sample ? state.rows : state.rows.filter((r) => !blankRow(r)) };
    },
    /** Why there is nothing to send yet, or null. */
    emptyReason() {
      if (state.tab === 'text') return state.text.trim() ? null : 'כתבו הודעה';
      if (state.tab === 'file') return state.file ? null : 'בחרו קובץ';
      return state.rows.some((r) => !blankRow(r)) ? null : 'מלאו לפחות שורה אחת';
    },
    /** Rows whose personal number is not 7 digits (it is sent in 24 bits, so it would arrive wrong). */
    badRows() {
      if (state.tab !== 'sicklist') return [];
      return state.rows.map((r, i) => (!blankRow(r) && !/^[0-9]{7}$/.test(String(r.pn).trim()) ? i + 1 : 0)).filter(Boolean);
    },
  };
  renderRows();
  setTab(state.tab);
  return api;
}

/** Renders a decoded message as HTML. */
export function renderContent(c) {
  if (!c) return '';
  if (c.type === 'text') return `<div class="dec-text" dir="auto">${esc(c.text)}</div>`;
  if (c.type === 'sicklist') {
    return `<table class="sl dec" dir="rtl"><thead><tr><th>#</th><th>מ.א</th><th>שם</th><th>סטטוס</th><th>הערה</th></tr></thead><tbody>${
      c.rows.map((r, i) => `<tr><td>${i + 1}</td><td class="pn">${esc(r.pn)}</td><td>${esc(r.name)}</td><td>${esc(r.status)}</td><td>${esc(r.note)}</td></tr>`).join('')
    }</tbody></table>`;
  }
  if (c.type === 'file') {
    const url = URL.createObjectURL(new Blob([c.data]));
    return `<div>קובץ <b dir="ltr">${esc(c.name)}</b> (${c.data.length} B): <a href="${url}" download="${esc(c.name)}">הורדה</a></div>`;
  }
  return '';
}
