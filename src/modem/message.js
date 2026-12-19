// Message container: what we send, encoded compactly, split into frames and
// reassembled on the other side.
//
// container = [type][flags][body...][crc32 of everything before]
//   type: 1 text, 2 sick list, 3 file
//   flags: bit0 = body is deflate-compressed, bit1 = text fields are UTF-8
//          (otherwise a 1-byte Hebrew code page, half the size of UTF-8)
import { crc32 } from './fec.js';
import { MAX_FRAMES } from './profiles.js';
import { packFrame } from './frame.js';
import { encodeRepair, decodeErasure } from './erasure.js';

export const TYPE = { text: 1, sicklist: 2, file: 3 };
export const STATUSES = ['גימלים', 'מרפאה', 'בית חולים', 'פטור', 'חזר לשירות', 'אחר'];
export { MAX_FRAMES };

// ---------- text: 1-byte Hebrew code page (ISO-8859-8 layout) or UTF-8 ----------
const isCodePage = (s) => [...s].every((ch) => {
  const c = ch.codePointAt(0);
  return c < 0x80 || (c >= 0x5d0 && c <= 0x5ea);
});

function encodeStr(s, utf8) {
  if (utf8) return new TextEncoder().encode(s);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    out[i] = c < 0x80 ? c : c - 0x5d0 + 0xe0;
  }
  return out;
}

function decodeStr(b, utf8) {
  if (utf8) return new TextDecoder().decode(b);
  let s = '';
  for (const c of b) s += c < 0x80 ? String.fromCharCode(c) : c >= 0xe0 && c <= 0xfa ? String.fromCharCode(c - 0xe0 + 0x5d0) : '?';
  return s;
}

class Writer {
  constructor() { this.a = []; }
  u8(v) { this.a.push(v & 0xff); }
  bytes(b) { for (const v of b) this.a.push(v); }
  str(b) {
    if (b.length > 255) b = b.slice(0, 255);
    this.u8(b.length);
    this.bytes(b);
  }
  out() { return Uint8Array.from(this.a); }
}

class Reader {
  constructor(b) { this.b = b; this.p = 0; }
  u8() {
    if (this.p >= this.b.length) throw new Error('truncated');
    return this.b[this.p++];
  }
  bytes(n) {
    if (this.p + n > this.b.length) throw new Error('truncated');
    const r = this.b.slice(this.p, this.p + n);
    this.p += n;
    return r;
  }
  str() { return this.bytes(this.u8()); }
  rest() { return this.b.slice(this.p); }
}

// ---------- compression (browser-native deflate) ----------
async function streamThrough(bytes, stream) {
  const res = new Response(new Blob([bytes]).stream().pipeThrough(stream));
  return new Uint8Array(await res.arrayBuffer());
}
const canCompress = typeof CompressionStream !== 'undefined';
const deflate = (b) => streamThrough(b, new CompressionStream('deflate-raw'));
const inflate = (b) => streamThrough(b, new DecompressionStream('deflate-raw'));

/** Body bytes for a content object, before compression. */
function encodeBody(content, utf8) {
  const w = new Writer();
  if (content.type === 'text') {
    w.bytes(encodeStr(content.text, utf8));
  } else if (content.type === 'sicklist') {
    w.u8(content.rows.length);
    for (const r of content.rows) {
      const pn = Math.max(0, Math.min(0xffffff, parseInt(r.pn, 10) || 0)); // 7 digits fit in 24 bits
      w.u8(pn >> 16);
      w.u8(pn >> 8);
      w.u8(pn);
      w.u8(Math.max(0, STATUSES.indexOf(r.status)));
      w.str(encodeStr(r.name || '', utf8));
      w.str(encodeStr(r.note || '', utf8));
    }
  } else if (content.type === 'file') {
    w.str(new TextEncoder().encode(content.name || 'file'));
    w.bytes(content.data);
  }
  return w.out();
}

function textOf(content) {
  if (content.type === 'text') return content.text;
  if (content.type === 'sicklist') return content.rows.map((r) => (r.name || '') + (r.note || '')).join('');
  return '';
}

/** Encodes content into container bytes, with size accounting for display. */
export async function encodeMessage(content) {
  const utf8 = !isCodePage(textOf(content));
  const body = encodeBody(content, utf8);
  let flags = utf8 ? 2 : 0;
  let payload = body;
  if (canCompress && content.type !== 'file') {
    const z = await deflate(body);
    if (z.length < body.length) {
      payload = z;
      flags |= 1;
    }
  } else if (canCompress) {
    const z = await deflate(body);
    if (z.length < body.length * 0.9) {
      payload = z;
      flags |= 1;
    }
  }
  const out = new Uint8Array(2 + payload.length + 4);
  out[0] = TYPE[content.type];
  out[1] = flags;
  out.set(payload, 2);
  const c = crc32(out, 0, out.length - 4);
  out[out.length - 4] = c >>> 24;
  out[out.length - 3] = (c >>> 16) & 0xff;
  out[out.length - 2] = (c >>> 8) & 0xff;
  out[out.length - 1] = c & 0xff;
  return { bytes: out, bodySize: body.length, compressed: (flags & 1) === 1, utf8 };
}

/** Container bytes -> content object (throws on corruption). */
export async function decodeMessage(bytes) {
  if (bytes.length < 6) throw new Error('message too short');
  const got = ((bytes[bytes.length - 4] << 24) | (bytes[bytes.length - 3] << 16) | (bytes[bytes.length - 2] << 8) | bytes[bytes.length - 1]) >>> 0;
  if (got !== crc32(bytes, 0, bytes.length - 4)) throw new Error('message checksum mismatch');
  const type = bytes[0];
  const flags = bytes[1];
  const utf8 = (flags & 2) !== 0;
  let body = bytes.slice(2, bytes.length - 4);
  if (flags & 1) body = await inflate(body);
  const r = new Reader(body);
  if (type === TYPE.text) return { type: 'text', text: decodeStr(r.rest(), utf8) };
  if (type === TYPE.sicklist) {
    const n = r.u8();
    const rows = [];
    for (let i = 0; i < n; i++) {
      const pn = (r.u8() << 16) | (r.u8() << 8) | r.u8();
      const status = STATUSES[r.u8()] ?? 'אחר';
      const name = decodeStr(r.str(), utf8);
      const note = decodeStr(r.str(), utf8);
      rows.push({ pn: String(pn).padStart(7, '0'), name, status, note });
    }
    return { type: 'sicklist', rows };
  }
  if (type === TYPE.file) {
    const name = new TextDecoder().decode(r.str());
    return { type: 'file', name, data: r.rest() };
  }
  throw new Error('unknown message type ' + type);
}

/** Number of repair frames for k data frames at the given ratio (0 = none). */
export function repairCount(k, ratio) {
  if (!ratio) return 0;
  return Math.min(256 - k, Math.max(1, Math.ceil(k * ratio)));
}

/**
 * Splits container bytes into packed frames for the given profile: k data
 * frames (idx 0..k-1), then m repair frames (idx k..k+m-1) from the erasure
 * code. A repair frame's len byte carries the length of the last data frame.
 */
export function toFrames(bytes, msgId, profile, repairRatio = 0) {
  const P = profile.payload;
  const k = Math.max(1, Math.ceil(bytes.length / P));
  if (k > MAX_FRAMES) throw new Error(`message too large for ${profile.name}: ${bytes.length} B (max ${profile.maxBytes} B)`);
  const frames = [];
  const blocks = [];
  for (let i = 0; i < k; i++) {
    const payload = bytes.slice(i * P, (i + 1) * P);
    const padded = new Uint8Array(P);
    padded.set(payload);
    blocks.push(padded);
    frames.push(packFrame({ msgId, idx: i, count: k, payload }, profile));
  }
  const lastLen = bytes.length - (k - 1) * P;
  const repair = encodeRepair(blocks, repairCount(k, repairRatio));
  repair.forEach((blk, i) => {
    frames.push(packFrame({ msgId, idx: k + i, count: k, payload: blk, len: lastLen }, profile));
  });
  return frames;
}

/** Collects decoded frames (from one or more receptions) into a message. */
/** Largest frame index the erasure code supports (rows 0..255). */
export const MAX_ROW = 255;

/**
 * n NEW repair frames (rows start..start+n-1) for a message already sent: the answer
 * to "send N more". Every new row is useful to the receiver, whichever frames it lost.
 * Returns fewer (possibly 0) when the code has no rows left.
 */
export function extraFrames(bytes, msgId, profile, start, n) {
  const P = profile.payload;
  const k = Math.max(1, Math.ceil(bytes.length / P));
  n = Math.max(0, Math.min(n, MAX_ROW + 1 - start));
  if (!n) return [];
  const blocks = [];
  for (let i = 0; i < k; i++) {
    const padded = new Uint8Array(P);
    padded.set(bytes.slice(i * P, (i + 1) * P));
    blocks.push(padded);
  }
  const lastLen = bytes.length - (k - 1) * P;
  return encodeRepair(blocks, n, start).map((blk, i) => packFrame({ msgId, idx: start + i, count: k, payload: blk, len: lastLen }, profile));
}

/**
 * "Send N more": N NEW repair frames (any k frames rebuild the message, so the receiver
 * only has to say how many it still needs, not which). Past the code's last row it falls
 * back to the original frames.
 */
export function moreFrames(bytes, msgId, profile, from, n, allFrames) {
  const list = extraFrames(bytes, msgId, profile, from, n);
  for (let i = 0; list.length < n && i < allFrames.length; i++) list.push(allFrames[i]);
  return list;
}

export class Assembler {
  constructor() {
    this.msgId = null;
    this.count = null; // k, the number of data frames
    this.parts = new Map(); // data idx -> payload
    this.raw = new Map(); // data idx -> padded payload
    this.repairs = new Map(); // repair idx -> padded payload
    this.lastLen = null;
  }
  add(frames) {
    const ok = frames.filter((f) => f.ok);
    if (this.msgId === null && ok.length) {
      const votes = new Map();
      for (const f of ok) votes.set(f.msgId, (votes.get(f.msgId) || 0) + 1);
      this.msgId = [...votes.entries()].sort((a, b) => b[1] - a[1])[0][0];
    }
    let added = 0;
    for (const f of ok) {
      if (f.msgId !== this.msgId) continue;
      this.count = f.count;
      if (f.idx < f.count) {
        if (this.parts.has(f.idx)) continue;
        this.parts.set(f.idx, f.payload);
        this.raw.set(f.idx, f.raw);
        if (f.idx === f.count - 1) this.lastLen = f.payload.length;
      } else {
        if (this.repairs.has(f.idx)) continue;
        this.repairs.set(f.idx, f.raw);
        this.lastLen ??= f.payload.length;
      }
      added++;
    }
    return added;
  }
  /** Distinct useful frames received (data + repair). */
  get received() {
    return this.parts.size + this.repairs.size;
  }
  /** Data frames not received (they may still be rebuilt from repair frames). */
  get missing() {
    if (this.count === null) return null;
    const m = [];
    for (let i = 0; i < this.count; i++) if (!this.parts.has(i)) m.push(i);
    return m;
  }
  /** How many more frames (of any kind) are needed to rebuild the message. */
  get need() {
    return this.count === null ? null : Math.max(0, this.count - this.received);
  }
  get complete() {
    return this.count !== null && this.received >= this.count;
  }
  /** Data frames that were lost but rebuilt from repair frames. */
  get rebuilt() {
    return this.complete ? this.count - this.parts.size : 0;
  }
  /**
   * Which data frames to send again: as many as are still needed, plus the same
   * share of extra frames as the repair ratio. null = nothing known, send all.
   */
  resendPlan(ratio = 0) {
    if (this.count === null) return null;
    const need = this.need;
    if (!need) return [];
    return this.missing.slice(0, need + (ratio ? Math.ceil(need * ratio) : 0));
  }
  /** How many frames to ask for: what is still needed plus a margin for losses. */
  askFor(margin = 0.25) {
    const need = this.need;
    if (need === null) return null;
    return need ? need + Math.ceil(need * margin) : 0;
  }
  bytes() {
    let blocks;
    if (this.parts.size === this.count) {
      blocks = [...Array(this.count).keys()].map((i) => this.parts.get(i));
    } else {
      const all = new Map([...this.raw, ...this.repairs]);
      blocks = decodeErasure(all, this.count);
      blocks[this.count - 1] = blocks[this.count - 1].slice(0, this.lastLen);
    }
    const total = blocks.reduce((a, c) => a + c.length, 0);
    const out = new Uint8Array(total);
    let p = 0;
    for (const c of blocks) {
      out.set(c, p);
      p += c.length;
    }
    return out;
  }
}
