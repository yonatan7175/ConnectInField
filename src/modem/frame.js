// Frame packing and the bit pipeline: bytes -> FEC -> interleave -> scramble -> symbols.
// Frame size depends on the profile (profile.frameBytes); every frame of a
// profile has the same length, the last one padded.
import {
  crc32, bytesToBits, bitsToBytes, convEncode, viterbiDecode,
  interleave, deinterleaveSoft, prbs,
} from './fec.js';
import { HEADER_BYTES, CRC_BYTES } from './profiles.js';
import { ofdmSymbols } from './ofdm.js';

/** len: value of the length byte (defaults to payload.length; repair frames carry the last data frame's length). */
export function packFrame({ msgId, idx, count, payload, len = payload.length }, profile) {
  const n = profile.frameBytes;
  const b = new Uint8Array(n);
  b[0] = (msgId >> 8) & 0xff;
  b[1] = msgId & 0xff;
  b[2] = idx;
  b[3] = count;
  b[4] = len;
  b.set(payload, HEADER_BYTES);
  const c = crc32(b, 0, n - CRC_BYTES);
  b[n - 4] = c >>> 24;
  b[n - 3] = (c >>> 16) & 0xff;
  b[n - 2] = (c >>> 8) & 0xff;
  b[n - 1] = c & 0xff;
  return b;
}

export function unpackFrame(b) {
  const n = b.length;
  const got = ((b[n - 4] << 24) | (b[n - 3] << 16) | (b[n - 2] << 8) | b[n - 1]) >>> 0;
  const crcOk = got === crc32(b, 0, n - CRC_BYTES);
  const len = Math.min(b[4], n - HEADER_BYTES - CRC_BYTES);
  return {
    crcOk,
    msgId: (b[0] << 8) | b[1],
    idx: b[2],
    count: b[3],
    payload: b.slice(HEADER_BYTES, HEADER_BYTES + len),
    raw: b.slice(HEADER_BYTES, n - CRC_BYTES), // full padded payload (needed for repair frames)
  };
}

/** Frame bytes -> symbol values (0..M-1). */
export function frameToSymbols(frameBytes, profile) {
  if (profile.kind === 'ofdm') return ofdmSymbols(frameBytes, profile);
  const coded = interleave(convEncode(bytesToBits(frameBytes)));
  const { bitsPerSym, nSym, codedBits } = profile;
  const symbols = new Uint8Array(nSym);
  for (let s = 0; s < nSym; s++) {
    let v = 0;
    for (let b = 0; b < bitsPerSym; b++) {
      const i = s * bitsPerSym + b;
      const bit = (i < codedBits ? coded[i] : 0) ^ prbs(i);
      v = (v << 1) | bit;
    }
    symbols[s] = v;
  }
  return symbols;
}

/** Soft bits (>0 means 1) -> frame bytes. */
export function softToFrameBytes(soft, profile) {
  const { codedBits, dataBits } = profile;
  const s = new Float64Array(codedBits);
  for (let i = 0; i < codedBits; i++) s[i] = prbs(i) ? -soft[i] : soft[i];
  const bits = viterbiDecode(deinterleaveSoft(s));
  return bitsToBytes(bits.subarray(0, dataBits));
}
