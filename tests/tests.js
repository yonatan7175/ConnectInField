// Modem self-tests. Open tests/index.html in a browser (or run tests/run.sh).
import { crc32, convEncode, viterbiDecode } from '../src/modem/fec.js';
import { PROFILE_LIST, PROFILES, RX_PROFILES } from '../src/modem/profiles.js';
import { modulate } from '../src/modem/modulator.js';
import { demodulate } from '../src/modem/demodulator.js';
import { encodeMessage, decodeMessage, toFrames, extraFrames, Assembler } from '../src/modem/message.js';
import { encodeRepair, decodeErasure } from '../src/modem/erasure.js';
import { unpackFrame } from '../src/modem/frame.js';
import { simulate, DEFAULT_PARAMS } from '../src/channel/channel.js';
import { StreamReceiver } from '../src/modem/stream-receiver.js';
import { warmupSnr, recommend, fadeStats, NEEDS, MARGIN_DB } from '../src/modem/linkquality.js';
import { makeBackground } from '../src/channel/noise.js';
const SR = 8000;
import { Rng } from '../src/dsp/rng.js';
import { toRate } from '../src/dsp/audio-utils.js';

const results = [];
const log = (ok, name, detail = '') => results.push({ ok, name, detail });

function eq(a, b) {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

const CLEAN = {
  ...DEFAULT_PARAMS, rangeKm: 0.5, doppler: 0, pttDelayMs: 0, squelch: true,
};

async function roundTrip(profile, content, params, warmupMs = 300) {
  const enc = await encodeMessage(content);
  const frames = toFrames(enc.bytes, 0x1234, profile);
  const { samples } = modulate(profile, frames, { warmupMs });
  const sim = simulate(samples, params);
  const res = demodulate(sim.rx, profile);
  const asm = new Assembler();
  asm.add(res.frames);
  let decoded = null;
  if (asm.complete) decoded = await decodeMessage(asm.bytes());
  return { frames: frames.length, ok: res.frames.filter((f) => f.ok).length, asm, decoded, sim, res };
}

const sick = {
  type: 'sicklist',
  rows: Array.from({ length: 30 }, (_, i) => ({
    pn: String(5000000 + i * 7919),
    name: ['ישראל ישראלי', 'דנה כהן', 'יוסי לוי', 'מיכל אברהם'][i % 4],
    status: ['גימלים', 'מרפאה', 'פטור'][i % 3],
    note: i % 5 === 0 ? 'חום 38' : '',
  })),
};

export async function run() {
  // CRC known vector
  log(crc32(new TextEncoder().encode('123456789')) === 0xcbf43926, 'CRC-32 check value');

  // Viterbi corrects scattered errors
  {
    const bits = Uint8Array.from({ length: 200 }, (_, i) => (i * 37 + 11) % 3 === 0 ? 1 : 0);
    const coded = convEncode(bits);
    const soft = Float64Array.from(coded, (b) => (b ? 1 : -1));
    for (const i of [5, 40, 41, 100, 230, 300]) soft[i] = -soft[i];
    const dec = viterbiDecode(soft).subarray(0, bits.length);
    log(eq(dec, bits), 'Viterbi corrects 6 bit errors');
  }

  // Erasure code: any k of k+m blocks rebuild the data
  {
    let allOk = true;
    for (const [k, m] of [[1, 1], [5, 2], [12, 6], [40, 40], [200, 55]]) {
      const data = Array.from({ length: k }, (_, j) => Uint8Array.from({ length: 48 }, (_, b) => (j * 31 + b * 7 + k) & 0xff));
      const rep = encodeRepair(data, m);
      // drop m random blocks, keep k
      const ids = [...Array(k + m).keys()].sort(() => Math.random() - 0.5).slice(0, k);
      const recv = new Map(ids.map((id) => [id, id < k ? data[id] : rep[id - k]]));
      const out = decodeErasure(recv, k);
      if (!out.every((blk, j) => eq(blk, data[j]))) allOk = false;
    }
    log(allOk, 'Erasure code rebuilds from any k of k+m blocks');
  }

  // Repair frames: lose frames, rebuild the message without a resend
  {
    const enc = await encodeMessage(sick);
    const p = PROFILES.normal;
    const frames = toFrames(enc.bytes, 0x77, p, 0.5);
    const k = frames[0][3];
    const asm = new Assembler();
    // lose the first 2 data frames and the last data frame (keeps len info via repair)
    const keep = frames.filter((_, i) => ![0, 1, k - 1].includes(i)).map((b) => ({ ...unpackFrame(b), ok: unpackFrame(b).crcOk }));
    asm.add(keep);
    let same = false;
    if (asm.complete) same = JSON.stringify((await decodeMessage(asm.bytes())).rows) === JSON.stringify(sick.rows);
    log(same, 'Lost 3 data frames rebuilt from repair frames', `k=${k}, sent ${frames.length}, rebuilt ${asm.rebuilt}`);
  }

  // Repair frames end to end through modulator + channel + demodulator
  {
    const enc = await encodeMessage(sick);
    const p = PROFILES.fast;
    const frames = toFrames(enc.bytes, 0x99, p, 0.5);
    const k = frames[0][3];
    const { samples, layout } = modulate(p, frames, { warmupMs: 300 });
    for (const i of [1, 3]) samples.fill(0, layout.frames[i].chirpStart, layout.frames[i].end); // erase 2 data frames
    const sim = simulate(samples, CLEAN);
    const asm = new Assembler();
    asm.add(demodulate(sim.rx, p).frames);
    let same = false;
    if (asm.complete) same = JSON.stringify((await decodeMessage(asm.bytes())).rows) === JSON.stringify(sick.rows);
    log(same && asm.rebuilt === 2, 'Repair frames end to end: 2 erased frames rebuilt', `k=${k}, repair ${frames.length - k}, received ${asm.received}, rebuilt ${asm.rebuilt}`);
  }

  // Streaming receiver: audio arrives in small chunks at 48 kHz, profile unknown,
  // silence before/after, then a resend of the lost frames completes the message.
  for (const profile of [PROFILES.fast, PROFILES.robust, PROFILES.turbo, ...RX_PROFILES.filter((p) => p.id !== p.base)]) {
    const content = { type: 'text', text: (() => { let z = 12345; return Array.from({ length: Math.round(profile.payload * 4.2) }, () => 'אבגדהוזחטיכלמנסעפצקרשת0123456789'[((z = (z * 1103515245 + 12345) >>> 0) >>> 16) % 32]).join(''); })() };
    const enc = await encodeMessage(content);
    const frames = toFrames(enc.bytes, 0x5a5a, profile, 0);
    const k = frames.length;
    const drop = [1, k - 1];
    const first = frames.filter((_, i) => !drop.includes(i));
    const resend = drop.map((i) => frames[i]);
    const got = [];
    const states = [];
    const rx = new StreamReceiver({ onMessage: (m) => got.push(m), onUpdate: (st) => states.push(st) });
    const feed = async (x8k) => {
      const x = toRate(x8k, 8000, 48000);
      for (let i = 0; i < x.length; i += 1024) {
        rx.push(x.subarray(i, i + 1024), 48000);
        while (rx.busy) await new Promise((r) => setTimeout(r, 0));
      }
    };
    const air = (list, seed) => simulate(modulate(profile, list, { warmupMs: 300 }).samples, { ...CLEAN, rangeKm: 3, doppler: 0.5, clockPpm: 120, seed }).rx;
    const silence = (sec) => new Float32Array(Math.round(sec * 8000)).map(() => (Math.random() - 0.5) * 0.002);
    await feed(silence(1));
    await feed(air(first, 3));
    await feed(silence(profile.frameSec + 3));
    const st = states[states.length - 1];
    const asked = st?.ask ?? 0;
    const partialOk = got.length === 0 && st?.receiving && st.need === drop.length && asked >= drop.length;
    // "Send N more": brand-new repair frames, not the lost ones.
    const more = extraFrames(enc.bytes, 0x5a5a, profile, k, asked);
    void resend;
    await feed(air(more, 4));
    await feed(silence(profile.frameSec + 2));
    const msg = got[0];
    const pass = partialOk && got.length === 1 && msg.content?.text === content.text && msg.profile.id === profile.id;
    log(pass, `stream receiver (${profile.name}): asks for N more, new repair frames complete it`,
      `k=${k} dropped=${drop} asked=${asked} messages=${got.length} detected=${msg?.profile.name}`);
    // It also measured the link and recommends a profile (here frames were lost on purpose).
    const l = msg?.link;
    log(l?.snr != null && l.snr > 15 && l.rec && l.lost > 0.2 && l.rec.id !== 'turbo', `stream receiver (${profile.name}): measures the link and recommends a profile`,
      `snr=${l?.snr?.toFixed(1)} lost=${l?.lost?.toFixed(2)} rec=${l?.rec?.id}`);
  }

  // Link quality: the warm-up SNR follows added white noise, and recommend() goes from
  // Turbo on a clean link down to Robust as the noise grows.
  {
    const p = PROFILES.normal;
    const frames = toFrames(new Uint8Array(100), 0x77, p, 0);
    const { samples, layout } = modulate(p, frames, { warmupMs: 400 });
    const chirp = layout.frames[0].chirpStart;
    let sig = 0;
    for (let i = layout.warmup; i < samples.length; i++) sig += samples[i] ** 2;
    sig /= samples.length - layout.warmup;
    const rows = [];
    let ok = true;
    for (const snr of [30, 20, 10, 0]) {
      // White noise at this SNR in a 3 kHz band (8 kHz sampling: the band is 3/4 of the total).
      const nz = makeBackground('white', samples.length, SR, new Rng(5));
      const a = Math.sqrt((sig / 10 ** (snr / 10)) / 0.75);
      const y = samples.map((v, i) => v + a * nz[i]);
      const w = warmupSnr(y, chirp, p.tones[p.tones.length >> 1]);
      const rec = recommend({ snr: w?.snr ?? null, current: 'normal', lost: 0 });
      rows.push(`${snr}→${w?.snr.toFixed(1)} ${rec?.id}`);
      ok &&= w != null && Math.abs(w.snr - snr) < 3;
    }
    const recs = rows.map((r) => r.split(' ')[1]);
    log(ok && recs[0] === 'turbo' && recs[3] === 'robust', 'link quality: warm-up SNR tracks the noise, recommendation follows', rows.join(' · '));
    // Not a warm-up (a data frame before the "chirp"): no measurement.
    const nw = warmupSnr(samples, layout.frames[2].chirpStart, p.tones[p.tones.length >> 1]);
    // Fades: no Turbo even with a strong signal, and the worst frame lowers the SNR used.
    const fr = (snrs, muted = 0) => snrs.map((v, i) => ({ pos: i, link: { cn0: v + 34.77, muted } }));
    const flat = recommend({ snr: 30, current: 'normal', fade: fadeStats(fr([20, 20, 20, 20])) });
    const faded = recommend({ snr: 30, current: 'normal', fade: fadeStats(fr([20, 20, 13, 20])) });
    const squelch = recommend({ snr: 30, current: 'normal', fade: fadeStats(fr([20, 20, 20], 0.1)) });
    log(nw === null && flat.id === 'turbo' && faded.id !== 'turbo' && squelch.id !== 'turbo',
      'link quality: no warm-up → no reading; fades → no Turbo', `data-frame=${nw} flat=${flat.id} faded=${faded.id} squelch=${squelch.id} (needs ${JSON.stringify(NEEDS)} +${MARGIN_DB})`);
    // Lost frames: go one step slower than what lost them.
    const lostRec = recommend({ snr: 40, current: 'fast', lost: 0.3 });
    log(lostRec.id === 'normal', 'link quality: 30% frames lost with Fast → Normal', lostRec.id);
  }

  // "Send N more": fresh repair rows rebuild a message whatever was lost, including
  // when some of the extra frames are lost too.
  {
    let z = 99;
    const bytes = Uint8Array.from({ length: 48 * 6 - 7 }, () => ((z = (z * 1103515245 + 12345) >>> 0) >>> 16) & 255);
    const p = PROFILES.normal;
    const frames = toFrames(bytes, 0x0101, p, 0.25); // k=6, rows 0..7
    const asm = new Assembler();
    const unpack = (f) => ({ ...unpackFrame(f), ok: true });
    asm.add([0, 2, 5].map((i) => unpack(frames[i]))); // 3 of 8 arrive
    const need1 = asm.need;
    const more1 = extraFrames(bytes, 0x0101, p, 8, asm.askFor(0.25)); // rows 8..
    asm.add([unpack(more1[1])]); // most of them are lost too
    const need2 = asm.need;
    const more2 = extraFrames(bytes, 0x0101, p, 8 + more1.length, need2);
    asm.add(more2.map(unpack));
    const same = asm.complete && asm.bytes().every((v, i) => v === bytes[i]) && asm.bytes().length === bytes.length;
    log(same && need1 === 3 && need2 === 2, '"Send N more": new repair frames rebuild the message',
      `need ${need1} → asked ${more1.length}, 1 arrived → need ${need2} → complete=${asm.complete}`);
  }

  // Message encode/decode without the modem
  {
    const enc = await encodeMessage(sick);
    const dec = await decodeMessage(enc.bytes);
    log(JSON.stringify(dec.rows) === JSON.stringify(sick.rows), 'Sick list encode/decode',
      `${enc.bytes.length} B on air (body ${enc.bodySize} B, compressed=${enc.compressed})`);
    const t = await decodeMessage((await encodeMessage({ type: 'text', text: 'שלום world 😀' })).bytes);
    log(t.text === 'שלום world 😀', 'Text with emoji falls back to UTF-8');
  }

  // Clean round trip per profile
  for (const p of PROFILE_LIST) {
    const t0 = performance.now();
    const r = await roundTrip(p, sick, CLEAN);
    const same = r.decoded && JSON.stringify(r.decoded.rows) === JSON.stringify(sick.rows);
    log(!!same, `Clean channel round trip: ${p.name}`, `${r.ok}/${r.frames} frames, ${(performance.now() - t0).toFixed(0)} ms`);
  }

  // Noisy but workable
  for (const p of PROFILE_LIST) {
    const r = await roundTrip(p, sick, { ...DEFAULT_PARAMS, rangeKm: 6, doppler: 0.5, kFactor: 6, seed: 7 });
    log(r.ok === r.frames, `6 km with fading: ${p.name}`, `${r.ok}/${r.frames} frames, CNR ${r.sim.cnrMean.toFixed(1)} dB`);
  }

  // Clock mismatch
  for (const p of PROFILE_LIST) {
    const r = await roundTrip(p, sick, { ...CLEAN, clockPpm: 300 });
    log(r.ok === r.frames, `Clock mismatch 300 ppm: ${p.name}`, `${r.ok}/${r.frames} frames`);
  }

  // PTT delay longer than the warm-up eats frame 0's chirp; it should be predicted.
  {
    const p = PROFILES.normal;
    const r = await roundTrip(p, sick, { ...CLEAN, pttDelayMs: 420 }, 300);
    log(true, 'PTT delay 420 ms vs 300 ms warm-up (informational)',
      `${r.ok}/${r.frames} frames; kinds: ${r.res.frames.map((f) => f.kind[0] + (f.ok ? '+' : '-')).join(' ')}`);
  }

  // Tilt + air coupling + engine noise
  for (const p of PROFILE_LIST) {
    const r = await roundTrip(p, sick, { ...CLEAN, coupling: 'air', bgType: 'engine', bgLevel: -12, tilt: 6 });
    log(r.ok === r.frames, `Air coupling + engine + tilt: ${p.name}`, `${r.ok}/${r.frames} frames`);
  }

  return results;
}
