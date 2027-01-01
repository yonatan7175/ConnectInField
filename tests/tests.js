// Modem self-tests. Open tests/index.html in a browser (or run tests/run.sh).
import { crc32, convEncode, viterbiDecode } from '../src/modem/fec.js';
import { ldpc, ldpcEncode, ldpcDecode } from '../src/modem/ldpc.js';
import { SR, SPEEDS, PROFILES, speed } from '../src/modem/profiles.js';
import { modulate, warmupTone } from '../src/modem/modulator.js';
import { demodulate } from '../src/modem/demodulator.js';
import { encodeMessage, decodeMessage, toFrames, moreFrames, Assembler } from '../src/modem/message.js';
import { encodeRepair, decodeErasure } from '../src/modem/erasure.js';
import { unpackFrame } from '../src/modem/frame.js';
import { simulate, DEFAULT_PARAMS } from '../src/channel/channel.js';
import { StreamReceiver } from '../src/modem/stream-receiver.js';
import { warmupSnr, recommend, recordingSnr, NEEDS } from '../src/modem/linkquality.js';
import { makeBackground } from '../src/channel/noise.js';
import { Rng, mulberry32 } from '../src/dsp/rng.js';
import { toRate, upsample } from '../src/dsp/audio-utils.js';
import { randomLink, pass } from './links.js';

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

  // LDPC (OFDM speeds): corrects noise that flips many bits, and says so when it cannot
  {
    const p = PROFILES['ofdm-4'], code = ldpc(p.dataBits, p.codedBits), r = new Rng(1);
    const bits = Uint8Array.from({ length: p.dataBits }, () => (r.uniform() < 0.5 ? 1 : 0));
    const noisy = (sigma) => Float64Array.from(ldpcEncode(code, bits), (b) => (2 * ((b ? 1 : -1) + sigma * r.gauss())) / sigma ** 2);
    const soft = noisy(0.75), flipped = ldpcEncode(code, bits).reduce((n, b, i) => n + (b !== +(soft[i] > 0)), 0);
    const good = ldpcDecode(code, soft), bad = ldpcDecode(code, noisy(1.5));
    log(good.broken === 0 && bits.every((b, i) => b === +(good.soft[i] > 0)) && bad.broken > 0,
      'LDPC corrects a noisy frame, and knows when it cannot', `${flipped} of ${p.codedBits} bits were wrong`);
  }

  // Lost blocks: rebuild the message without a resend, then with "send N more", at another speed
  {
    const r = mulberry32(7);
    for (const [p, slower] of [[PROFILES.normal, PROFILES.robust], [PROFILES['ofdm-6'], PROFILES['ofdm-2']]]) {
      const bytes = Uint8Array.from({ length: p.block * 9 - 7 }, () => 256 * r());
      const get = (list, profile) => list.map((f) => ({ ...unpackFrame(f), profile }));
      const frames = toFrames(bytes, 0x77, p, 0.5);
      const a = new Assembler();
      a.add(get(frames.slice(p.blocks === 1 ? 4 : 1), p)); // the start is lost
      const b = new Assembler();
      b.add(get(frames.slice(0, 1), p)); // nearly everything is lost
      const need = b.need, ask = b.askFor();
      const more = moreFrames(bytes, 0x77, slower, frames.length * p.blocks, ask);
      b.add(get(more, slower));
      log(a.complete && eq(a.bytes(), bytes) && a.rebuilt === 4 && b.complete && eq(b.bytes(), bytes),
        `Lost parts (${p.name}): rebuilt from repair parts, or after "send N more" at ${slower.name}`,
        `rebuilt ${a.rebuilt} of 9; missing ${need} -> asked ${ask} -> ${more.length} frames`);
    }
  }

  // Block numbers run out at 255: a big message still completes, by sending the first ones again
  {
    const p = PROFILES['ofdm-7'], bytes = new Uint8Array(p.maxBytes).map((_, i) => i * 31);
    const more = moreFrames(bytes, 1, p, 250, 12).map((f) => unpackFrame(f).idx);
    log(eq(more, [250, 0, 5]), 'Numbers of extra parts wrap around', more.join(' '));
  }

  // Playing: the upsampler keeps every tone of ours at its level
  {
    const gains = [400, 1500, 2800].map((f) => {
      const y = upsample(Float32Array.from({ length: 8000 }, (_, i) => Math.sin((2 * Math.PI * f * i) / SR)), SR, 48000).subarray(4000, 44000);
      return 10 * Math.log10((2 * y.reduce((a, v) => a + v * v, 0)) / y.length);
    });
    log(gains.every((g) => Math.abs(g) < 0.1), 'Upsampling for the speaker is flat', gains.map((g) => g.toFixed(2)).join(' / ') + ' dB at 400 / 1500 / 2800 Hz');
  }

  // Live receiver: sound arrives in small pieces at 48 kHz, at a speed nobody announced. Two
  // frames are lost, it asks for N more, and new repair frames complete the message.
  for (const profile of SPEEDS) {
    const r = mulberry32(profile.step), F = 6;
    const bytes = (await encodeMessage({ type: 'file', name: 'x', data: Uint8Array.from({ length: F * profile.blocks * profile.block - 20 }, () => 256 * r()) })).bytes;
    const got = [];
    let st = null;
    const rx = new StreamReceiver({ onMessage: (m) => got.push(m), onUpdate: (s) => { st = s; } });
    const feed = async (x8k) => {
      const x = toRate(x8k, SR, 48000);
      for (let i = 0; i < x.length; i += 1024) {
        rx.push(x.subarray(i, i + 1024), 48000);
        while (rx.busy) await new Promise((res) => setTimeout(res, 0));
      }
    };
    const air = (list, seed) => simulate(modulate(profile, list, { warmupMs: 300 }).samples, { ...CLEAN, rangeKm: 3, doppler: 0.5, clockPpm: 120, seed }).rx;
    const silence = (sec) => new Float32Array(Math.round(sec * SR)).map(() => (Math.random() - 0.5) * 0.002);
    const frames = toFrames(bytes, 0x5a5a, profile);
    await feed(silence(1));
    await feed(air(frames.filter((_, i) => i !== 1 && i !== F - 1), 3));
    await feed(silence(3));
    const { receiving, need, ask, idleSec } = st;
    await feed(air(moreFrames(bytes, 0x5a5a, profile, F * profile.blocks, ask), 4));
    await feed(silence(3));
    const m = got[0];
    log(receiving && need === 2 * profile.blocks && idleSec > 2 && got.length === 1 && m.content?.type === 'file' && m.profile === profile && m.link.snr > 10,
      `Live receiver, ${profile.name}: recognises it, asks for more, completes the message`,
      `needs ${need} of ${F * profile.blocks} -> asks ${ask}; signal ${m?.link.snr?.toFixed(0)} dB -> recommends ${m && speed(m.link.rec.step).name}`);
  }

  // Live receiver: a transmission too weak for its speed is still heard, and gets good advice
  {
    const p = PROFILES['ofdm-7'];
    const { samples } = modulate(p, toFrames(new Uint8Array(4000).map((_, i) => i * 7), 5, p), { warmupMs: 400 });
    const noise = new Rng(4);
    const x = new Float32Array(samples.length + 4 * SR).map((_, i) => (samples[i - SR] ?? 0) + 0.12 * noise.gauss());
    let st = null, messages = 0;
    const rx = new StreamReceiver({ onUpdate: (s) => { st = s; }, onMessage: () => messages++ });
    for (let i = 0; i < x.length; i += 512) rx.push(x.subarray(i, i + 512), SR);
    await new Promise((res) => setTimeout(res, 0));
    const { link } = st;
    log(messages === 0 && link?.step === 10 && link.lost === 1 && link.rec.step >= 5 && link.rec.step <= 8,
      'Live receiver: hears a transmission it cannot decode, and says which speed to use', `heard ${link && speed(link.step).name} at ${link?.snr.toFixed(1)} dB -> use ${link && speed(link.rec.step).name}`);
  }

  // Link quality: both measures follow the noise. (White noise is the best case for OFDM, which
  // then reads a few dB more than the tone; on uneven links it reads less.)
  {
    const rows = [];
    let ok = true;
    for (const snr of [15, 5, -5]) {
      const read = ['normal', 'ofdm-2'].map((id) => {
        const p = PROFILES[id], { samples, layout } = modulate(p, toFrames(new Uint8Array(100), 0x77, p), { warmupMs: 400 });
        const level = Math.sqrt(samples.subarray(0, layout.warmup).reduce((a, v) => a + v * v, 0) / layout.warmup);
        const noise = makeBackground('white', samples.length, SR, new Rng(5));
        const a = (level * 10 ** (-(snr + 3) / 20)) / Math.sqrt(0.75); // in a 3 kHz band: 3/4 of the whole
        const x = samples.map((v, i) => v + a * noise[i]);
        return recordingSnr(x, demodulate(x, p), p);
      });
      ok &&= Math.abs(read[0] - snr) < 2 && read[1] > snr && read[1] < snr + 6;
      rows.push(`${snr}: ${read.map((v) => v?.toFixed(1)).join(' / ')}`);
    }
    const p = PROFILES.normal, { samples, layout } = modulate(p, toFrames(new Uint8Array(100), 0x77, p), { warmupMs: 400 });
    const none = [layout.frames[2].start, 2000].map((at, i) => warmupSnr(i ? new Float32Array(4000) : samples, at, warmupTone(p)));
    log(ok && none.every((v) => v === null), 'Link quality: FSK tone / OFDM frame follow the noise; no tone, no reading', rows.join(' · ') + ' dB');
  }
  {
    const to = (o) => recommend(o).step;
    const climbs = NEEDS.every((n, i) => i === 0 || n > NEEDS[i - 1]);
    log(climbs && to({ snr: 30, step: 5 }) === 10 && to({ snr: -20, step: 5 }) === 1 && recommend({ snr: -20, step: 5 }).weak
      && to({ snr: 40, step: 1 }) === 5 && to({ snr: 30, step: 7, lost: 0.5 }) === 7 && to({ snr: 30, step: 3, lost: 0.5 }) === 2 && to({ snr: null, step: 6 }) === 6,
      'Recommendation: follows the signal, careful after FSK and after lost frames');
  }

  // Random links that no parameter was chosen on (links.js; many more in tests/links.html)
  for (const [kind, steps] of [['radio', [3, 4, 5, 6]], ['near', [4, 5, 6]], ['room', [4, 5, 6, 7, 8]]]) {
    const rows = [];
    let ok = true;
    for (const step of steps) {
      const p = speed(step), { samples } = modulate(p, toFrames(new Uint8Array(p.block * p.blocks * 4), 9, p), { warmupMs: 400 });
      let n = 0;
      for (let seed = 5001; seed <= 5010; seed++) n += demodulate(pass(samples, randomLink(seed, kind)).rx, p).frames.filter((f) => f.ok).length;
      ok &&= n >= (step === steps[steps.length - 1] ? 32 : 36);
      rows.push(`${p.name}: ${n}/40`);
    }
    log(ok, `10 random links (${kind})`, rows.join(', '));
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

  // Every speed through the 624 simulator
  for (const [what, params] of [
    ['clean', CLEAN],
    ['clocks 300 ppm apart', { ...CLEAN, clockPpm: 300 }],
    ['held in the air, engine noise', { ...CLEAN, coupling: 'air', bgType: 'engine', bgLevel: -12, tilt: 6 }],
  ]) {
    const rows = [];
    for (const p of SPEEDS.slice(0, what === 'clean' ? 10 : 8)) {
      const r = await roundTrip(p, sick, params);
      rows.push({ ok: r.ok === r.frames && JSON.stringify(r.decoded?.rows) === JSON.stringify(sick.rows), text: `${p.code}: ${r.ok}/${r.frames}` });
    }
    log(rows.every((r) => r.ok), `624 simulator, ${what}`, rows.map((r) => r.text).join('  '));
  }

  return results;
}
