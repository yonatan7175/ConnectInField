// Channel parameter definitions, presets, and the slider panel built from them.
import { BACKGROUNDS } from '../channel/noise.js';
import { DEFAULT_PARAMS } from '../channel/channel.js';

export const PARAM_GROUPS = [
  {
    title: 'מרחק ושטח',
    he: '',
    items: [
      { key: 'rangeKm', label: 'מרחק', unit: 'ק"מ', min: 0.2, max: 30, step: 0.1, sweep: true },
      { key: 'amplifier', label: 'מגבר 15 וואט', type: 'bool' },
      { key: 'terrainLoss', label: 'הסתרה (גבעות, מבנים)', unit: 'dB', min: 0, max: 40, step: 1, sweep: true },
    ],
    derived: 'cnr',
  },
  {
    title: 'דעיכות (תנועה)',
    he: '',
    items: [
      { key: 'doppler', label: 'מהירות הדעיכות', unit: 'Hz', min: 0, max: 10, step: 0.1, hint: '0 עומדים · 1~ הליכה · 4~ רכב', sweep: true },
      { key: 'kFactor', label: 'קו ראייה (K)', unit: 'dB', min: -10, max: 20, step: 1, hint: 'גבוה = המסלול הישיר חזק, דעיכות רדודות' },
    ],
  },
  {
    title: 'רעשי רקע אצל השולח',
    he: '',
    items: [
      { key: 'bgType', label: 'סוג', type: 'select', options: BACKGROUNDS },
      { key: 'bgLevel', label: 'עוצמה ביחס לאות שלנו', unit: 'dB', min: -40, max: 10, step: 1, sweep: true },
    ],
  },
  {
    title: 'ערוץ השמע במכשיר',
    he: '',
    items: [
      { key: 'lowCut', label: 'תדר חיתוך תחתון', unit: 'Hz', min: 50, max: 1000, step: 10, sweep: true },
      { key: 'highCut', label: 'תדר חיתוך עליון', unit: 'Hz', min: 1500, max: 3900, step: 50, sweep: true },
      { key: 'tilt', label: 'הטיית תדרים (emphasis)', unit: 'dB', min: -12, max: 12, step: 1, sweep: true },
      { key: 'squelch', label: 'השתקה (squelch)', type: 'bool' },
      { key: 'pttDelayMs', label: 'השהיית PTT', unit: 'ms', min: 0, max: 1500, step: 10, sweep: true },
    ],
  },
  {
    title: 'הפרעות ואובדן',
    he: '',
    items: [
      { key: 'dropoutRate', label: 'נפילות אות', unit: 'לדקה', min: 0, max: 30, step: 1, sweep: true },
      { key: 'dropoutMs', label: 'אורך נפילה', unit: 'ms', min: 20, max: 2000, step: 10, sweep: true },
      { key: 'impulseRate', label: 'רעשי סטטי', unit: 'לשנייה', min: 0, max: 20, step: 0.5, sweep: true },
      { key: 'humLevel', label: 'זמזום 50 Hz', unit: 'dB', min: -60, max: 0, step: 1, off: -60, sweep: true },
      { key: 'interfLevel', label: 'צליל מפריע', unit: 'dB', min: -60, max: 0, step: 1, off: -60, sweep: true },
      { key: 'interfFreq', label: 'תדר הצליל המפריע', unit: 'Hz', min: 300, max: 3500, step: 10 },
    ],
  },
  {
    title: 'חיבור טלפון ↔ מכשיר',
    he: '',
    items: [
      { key: 'coupling', label: 'חיבור', type: 'select', options: { cable: 'כבל שמע', air: 'רמקול מוחזק ליד האפרכסת' } },
      { key: 'reverbDb', label: 'הד (רק באוויר)', unit: 'dB', min: -40, max: 0, step: 1, hint: 'חדר רגיל במטר: 10- בערך. טלפון צמוד לאפרכסת: 25- ומטה', sweep: true },
      { key: 'txGainDb', label: 'עוצמת השולח', unit: 'dB', min: -20, max: 12, step: 1, sweep: true },
      { key: 'rxGainDb', label: 'הגבר כניסה במקלט', unit: 'dB', min: -20, max: 20, step: 1, sweep: true },
      { key: 'clockPpm', label: 'הפרש שעונים', unit: 'ppm', min: -500, max: 500, step: 5, sweep: true },
    ],
  },
];

export const ALL_ITEMS = PARAM_GROUPS.flatMap((g) => g.items);

const BASE = { ...DEFAULT_PARAMS };
export const PRESETS = [
  {
    id: 'lab', name: 'מעבדה: כבל נקי',
    p: { rangeKm: 0.5, doppler: 0, bgType: 'none', pttDelayMs: 150 },
  },
  {
    id: 'field', name: 'שטח: 3 ק"מ ברגל',
    p: { rangeKm: 3, doppler: 0.8, kFactor: 6, bgType: 'wind', bgLevel: -22, clockPpm: 60 },
  },
  {
    id: 'edge', name: 'קצה הטווח: 8 ק"מ',
    p: { rangeKm: 8, doppler: 0.8, kFactor: 3, bgType: 'wind', bgLevel: -22, clockPpm: 60 },
  },
  {
    id: 'apc', name: 'נגמ"ש בתנועה: 4 ק"מ',
    p: { rangeKm: 4, doppler: 4, kFactor: 0, bgType: 'engine', bgLevel: -8, clockPpm: 100 },
  },
  {
    id: 'air', name: 'טלפון ליד האפרכסת',
    p: { coupling: 'air', reverbDb: -10, bgType: 'babble', bgLevel: -14, rangeKm: 3, doppler: 0.5, txGainDb: -4, clockPpm: 80 },
  },
  {
    id: 'bad', name: 'יום רע',
    p: {
      rangeKm: 9, terrainLoss: 4, doppler: 2, kFactor: 0, impulseRate: 2, dropoutRate: 6, dropoutMs: 400,
      clockPpm: 150, pttDelayMs: 450, humLevel: -30, bgType: 'gunfire', bgLevel: -10,
    },
  },
].map((x) => ({ ...x, params: { ...BASE, ...x.p } }));

export function formatValue(item, v) {
  if (item.type === 'bool') return v ? 'פועל' : 'כבוי';
  if (item.type === 'select') return item.options[v];
  if (item.off !== undefined && v <= item.off) return 'כבוי';
  const dec = item.step < 1 ? 1 : 0;
  return `${Number(v).toFixed(dec)} ${item.unit}`;
}

/** Builds the slider panel. onChange(key, value) is called on every change. */
export function buildControls(root, params, onChange, derivedText) {
  const inputs = new Map();
  root.innerHTML = '';
  for (const g of PARAM_GROUPS) {
    const sec = document.createElement('details');
    sec.className = 'pgroup';
    sec.open = true;
    sec.innerHTML = `<summary>${g.title}</summary>`;
    for (const it of g.items) {
      const row = document.createElement('div');
      row.className = 'prow' + (it.type === 'bool' ? ' bool' : '');
      const id = 'p_' + it.key;
      if (it.type === 'bool') {
        row.innerHTML = `<label for="${id}">${it.label}</label><input id="${id}" type="checkbox" class="switch">`;
      } else if (it.type === 'select') {
        const opts = Object.entries(it.options).map(([k, v]) => `<option value="${k}">${v}</option>`).join('');
        row.innerHTML = `<label for="${id}">${it.label}</label><select id="${id}">${opts}</select>`;
      } else {
        row.innerHTML = `<div class="pr-top"><label for="${id}">${it.label}</label><output></output></div>
          <input id="${id}" type="range" min="${it.min}" max="${it.max}" step="${it.step}">
          ${it.hint ? `<div class="hint">${it.hint}</div>` : ''}`;
      }
      const input = row.querySelector('input,select');
      const out = row.querySelector('output');
      const read = () => (it.type === 'bool' ? input.checked : it.type === 'select' ? input.value : parseFloat(input.value));
      input.addEventListener('input', () => {
        const v = read();
        if (out) out.textContent = formatValue(it, v);
        onChange(it.key, v);
      });
      inputs.set(it.key, { input, out, it });
      sec.appendChild(row);
    }
    if (g.derived) {
      const d = document.createElement('div');
      d.className = 'derived';
      d.dataset.derived = g.derived;
      sec.appendChild(d);
    }
    root.appendChild(sec);
  }
  const api = {
    set(p) {
      for (const [k, { input, out, it }] of inputs) {
        if (it.type === 'bool') input.checked = !!p[k];
        else input.value = p[k];
        if (out) out.textContent = formatValue(it, p[k]);
      }
      api.updateDerived(p);
    },
    updateDerived(p) {
      const el = root.querySelector('[data-derived="cnr"]');
      if (el) el.innerHTML = derivedText(p);
    },
  };
  api.set(params);
  return api;
}
