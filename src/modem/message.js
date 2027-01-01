// Message container: what we send, encoded compactly, cut into blocks that travel in frames, and
// put together again on the other side.
//
// container = [type][flags][body...][crc32 of everything before]
//   type: 1 text, 2 sick list, 3 file
//   flags: bit0 = body is deflate-compressed, bit1 = text fields are UTF-8
//          (otherwise a 1-byte Hebrew code page, half the size of UTF-8)
import { crc32 } from './fec.js';
import { packFrame } from './frame.js';
import { encodeRepair, decodeErasure } from './erasure.js';

export const TYPE = { text: 1, sicklist: 2, file: 3 };
export const STATUSES = ['גימלים', 'מרפאה', 'בית חולים', 'פטור', 'חזר לשירות', 'אחר'];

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

// ---------- blocks and frames ----------
// The message is cut into k blocks. After them come repair blocks (erasure.js), as many as we
// like: any k different blocks rebuild the message. So every new frame helps a receiver,
// whichever ones it lost, and it only has to say how many blocks it still needs.

const NUMBERS = 256; // block numbers the erasure code has

/** Repair frames to add to n frames, for a share like 0.25 (0 = none). */
export const repairCount = (n, ratio) => (ratio ? Math.max(1, Math.ceil(n * ratio)) : 0);

/** How many blocks and frames a message of this size takes, repair included. */
export function sizeOf(bytes, profile, repairRatio = 0) {
  const k = Math.max(1, Math.ceil(bytes.length / profile.block));
  const data = Math.ceil(k / profile.blocks);
  return { k, data, frames: data + repairCount(data, repairRatio) };
}

/** n frames with the blocks from number `start` on. Fewer when the block numbers (0..255) run out. */
function framesFrom(bytes, msgId, profile, start, n) {
  const { block, blocks } = profile;
  const { k } = sizeOf(bytes, profile);
  const message = Array.from({ length: k }, (_, i) => {
    const b = new Uint8Array(block); // the last one is padded with zeros
    b.set(bytes.subarray(i * block, (i + 1) * block));
    return b;
  });
  n = Math.min(n, Math.floor((NUMBERS - start) / blocks));
  const from = Math.max(k, start), end = start + n * blocks;
  const repair = end > from ? encodeRepair(message, end - from, from) : [];
  return Array.from({ length: n }, (_, f) => {
    const idx = start + f * blocks;
    const data = new Uint8Array(blocks * block);
    for (let j = 0; j < blocks; j++) data.set(message[idx + j] ?? repair[idx + j - from], j * block);
    const last = Math.min(idx + blocks, k) - 1; // the last message block in this frame, or of all
    const len = last === k - 1 ? bytes.length - last * block : block;
    return packFrame({ msgId, idx, count: k, len, data }, profile);
  });
}

/** A message's bytes -> its frames: the message itself, then repair frames. */
export function toFrames(bytes, msgId, profile, repairRatio = 0) {
  if (bytes.length > profile.maxBytes) throw new Error(`message too large for ${profile.name}: ${bytes.length} B (max ${profile.maxBytes} B)`);
  return framesFrom(bytes, msgId, profile, 0, sizeOf(bytes, profile, repairRatio).frames);
}

/**
 * The answer to "send N more": frames with at least N new blocks, from number `start` on. Any
 * speed with the same block size will do. When the numbers run out, the first ones go again.
 */
export function moreFrames(bytes, msgId, profile, start, blocks) {
  const n = Math.ceil(blocks / profile.blocks);
  const list = framesFrom(bytes, msgId, profile, start, n);
  return list.length < n ? [...list, ...framesFrom(bytes, msgId, profile, 0, n - list.length)] : list;
}

/** Collects the blocks of decoded frames, from one or more transmissions, into a message. */
export class Assembler {
  constructor() {
    this.msgId = null;
    this.count = null; // k: this many blocks rebuild the message
    this.blocks = new Map(); // number -> bytes
    this.lastLen = null; // bytes in use in block k - 1
  }
  add(frames) {
    const ok = frames.filter((f) => f.ok);
    if (this.msgId === null && ok.length) { // a recording may hold several messages: take the main one
      const votes = new Map();
      for (const f of ok) votes.set(f.msgId, (votes.get(f.msgId) || 0) + 1);
      this.msgId = [...votes.entries()].sort((a, b) => b[1] - a[1])[0][0];
    }
    for (const { msgId, idx, count, len, data, profile } of ok) {
      if (msgId !== this.msgId) continue;
      this.count = count;
      for (let j = 0; j < profile.blocks; j++) this.blocks.set(idx + j, data.subarray(j * profile.block, (j + 1) * profile.block));
      if (idx + profile.blocks >= count) this.lastLen = len;
    }
  }
  /** Different blocks received. */
  get received() {
    return this.blocks.size;
  }
  /** How many more blocks (any of them) are needed to rebuild the message. */
  get need() {
    return this.count === null ? null : Math.max(0, this.count - this.received);
  }
  get complete() {
    return this.need === 0;
  }
  /** Message blocks that were lost but rebuilt from repair blocks. */
  get rebuilt() {
    return this.complete ? this.count - [...this.blocks.keys()].filter((i) => i < this.count).length : 0;
  }
  /** How many blocks to ask for: what is still needed, and a margin for losses. */
  askFor(margin = 0.25) {
    return this.need === null ? null : Math.ceil(this.need * (1 + margin));
  }
  bytes() {
    const blocks = decodeErasure(this.blocks, this.count);
    const size = blocks[0].length;
    const out = new Uint8Array(size * this.count);
    blocks.forEach((b, i) => out.set(b, i * size));
    return out.subarray(0, size * (this.count - 1) + this.lastLen);
  }
}
