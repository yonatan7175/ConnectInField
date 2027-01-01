// A frame's bytes, and its way to the values that are sent (tones, or carriers of ofdm.js).
//
//   msgId(2)  the same for all frames of a message
//   idx(1)    number of the first block in the frame
//   count(1)  how many blocks the message has
//   len(1)    bytes in use in the last message block the frame has (message.js)
//   data(N)   one or more blocks
//   crc32(4)  tells a good frame from a broken one
import {
  crc32, bytesToBits, bitsToBytes, convEncode, viterbiDecode,
  interleave, deinterleaveSoft, prbs,
} from './fec.js';
import { HEADER_BYTES, CRC_BYTES } from './profiles.js';
import { ofdmValues } from './ofdm.js';

export function packFrame({ msgId, idx, count, len, data }, profile) {
  const n = profile.frameBytes;
  const b = new Uint8Array(n);
  b.set([msgId >> 8, msgId, idx, count, len]);
  b.set(data, HEADER_BYTES);
  new DataView(b.buffer).setUint32(n - CRC_BYTES, crc32(b, 0, n - CRC_BYTES));
  return b;
}

export function unpackFrame(b) {
  const end = b.length - CRC_BYTES;
  return {
    ok: new DataView(b.buffer, b.byteOffset).getUint32(end) === crc32(b, 0, end),
    msgId: (b[0] << 8) | b[1],
    idx: b[2],
    count: b[3],
    len: b[4],
    data: b.slice(HEADER_BYTES, end),
  };
}

/** Frame bytes -> the values to send, one after the other (FSK: 0..M-1). */
export function frameToSymbols(frameBytes, profile) {
  if (profile.kind === 'ofdm') return ofdmValues(frameBytes, profile);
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

/** FSK: soft bits (> 0 means 1) -> frame bytes. */
export function softToFrameBytes(soft, profile) {
  const { codedBits, dataBits } = profile;
  const s = new Float64Array(codedBits);
  for (let i = 0; i < codedBits; i++) s[i] = prbs(i) ? -soft[i] : soft[i];
  const bits = viterbiDecode(deinterleaveSoft(s));
  return bitsToBytes(bits.subarray(0, dataBits));
}
