// The speeds, in two separate modes with a scale of their own:
//   FSK 1-3    very weak reception. One tone at a time: slow, but it gets through when nothing else does.
//   OFDM 1-7   normal reception (ofdm.js): 288 tones together. All seven sound the same; what
//              changes is how much data a frame carries.
// Nobody has to agree on a mode or a speed: the receiver recognises them.

export const SR = 8000; // the radio voice channel is < 4 kHz, so 8 kHz is plenty
export const AMP = 0.5; // tone amplitude: 6 dB of headroom before the radio's limiter

// A message is cut into blocks, and a frame carries one or more of them (frame.js):
//   msgId(2) idx(1) count(1) len(1) blocks(N) crc32(4)
export const HEADER_BYTES = 5;
export const CRC_BYTES = 4;
export const MAX_BLOCKS = 200; // of 256 numbers, so that a full message still has 28% repair blocks

// ---------- FSK ----------
// Tones are spaced at multiples of the symbol rate, so each one can be measured on its own.
// "hop" = groups of tones used in turn: the echo of a tone then falls on tones the receiver is
// not choosing between, which cut errors 4-8 times in echoey rooms. All stay in 600-2600 Hz,
// where phones and the radio's voice channel are good.
const FSK = [
  { id: 'robust', M: 8, hop: 4, baud: 62.5, chirpDur: 0.3, note: '8 תדרים, צלילים ארוכים. עובר גם כשכמעט לא שומעים.' },
  { id: 'robust-16', M: 16, hop: 2, baud: 62.5, chirpDur: 0.3, note: '16 תדרים, צלילים ארוכים. עמיד כמעט כמו 1.' },
  { id: 'normal', M: 8, hop: 2, baud: 125, chirpDur: 0.2, note: '8 תדרים, צלילים קצרים.' },
];
const FSK_BLOCK = 48;

function makeFsk({ M, hop, baud, chirpDur, ...rest }) {
  const frameBytes = HEADER_BYTES + FSK_BLOCK + CRC_BYTES;
  const dataBits = frameBytes * 8;
  const codedBits = (dataBits + 6) * 2;
  const bitsPerSym = Math.log2(M);
  const nSym = Math.ceil(codedBits / bitsPerSym);
  const sps = SR / baud;
  const chirpLen = Math.round(chirpDur * SR);
  return {
    ...rest, kind: 'fsk', M, hop, baud, sps, bitsPerSym, nSym, chirpLen,
    tones: Array.from({ length: M * hop }, (_, k) => 600 + k * baud),
    block: FSK_BLOCK, blocks: 1, frameBytes, dataBits, codedBits,
    frameLen: chirpLen + nSym * sps,
  };
}

// ---------- OFDM ----------
// 309 carriers, 7.8 Hz apart, in 400-2800 Hz. Band, symbol length and guard were chosen on
// hundreds of random simulated links, not on one pair of radios (README).
const carriers = Array.from({ length: 309 }, (_, c) => c);
const isPilot = (c) => c % 16 === 0 || c === carriers.length - 1;
export const OFDM = {
  nfft: 1024, // samples in a symbol (128 ms)
  cp: 64, // guard before each symbol (8 ms), which swallows echoes
  preLen: 512, // samples in the preamble
  kLo: 52, // the first carrier, in steps of 7.8 Hz
  nc: carriers.length,
  pilots: carriers.filter(isPilot), // carriers with a known value
  data: carriers.filter((c) => !isPilot(c)),
};
const OFDM_BLOCK = 135; // the same at every level, so one message can mix levels

// blocks: per frame. bps: bits on each carrier. copies: how many times each bit is sent.
// rms: loudness. The simple signals (bps 2) do not mind the distortion that comes with it.
const LEVELS = [
  { id: 'ofdm-1', blocks: 1, bps: 2, copies: 4, rms: 0.4, note: '288 תדרים יחד, כל ביט נשלח 4 פעמים.' },
  { id: 'ofdm-2', blocks: 1, bps: 2, copies: 2, rms: 0.4, note: '288 תדרים יחד, כל ביט נשלח פעמיים.' },
  { id: 'ofdm-3', blocks: 1, bps: 2, copies: 1, rms: 0.4, note: '288 תדרים יחד, 2 ביטים בכל תדר.' },
  { id: 'ofdm-4', blocks: 2, bps: 4, copies: 1, rms: 0.28, note: '288 תדרים יחד, 4 ביטים בכל תדר.' },
  { id: 'ofdm-5', blocks: 3, bps: 4, copies: 1, rms: 0.28, note: '4 ביטים בכל תדר, פחות תיקון שגיאות.' },
  { id: 'ofdm-6', blocks: 4, bps: 6, copies: 1, rms: 0.28, note: '6 ביטים בכל תדר. צריך קשר נקי מאוד.' },
  { id: 'ofdm-7', blocks: 5, bps: 6, copies: 1, rms: 0.28, note: '6 ביטים בכל תדר, מעט תיקון שגיאות. לקשר מושלם.' },
];

function makeOfdm(d) {
  const { nfft, cp, preLen, kLo, data } = OFDM;
  const frameBytes = HEADER_BYTES + d.blocks * OFDM_BLOCK + CRC_BYTES;
  const symbols = 4 * d.copies;
  return {
    ...d, kind: 'ofdm', symbols, nSym: symbols * data.length,
    tones: carriers.map((c) => ((kLo + c) * SR) / nfft),
    block: OFDM_BLOCK, frameBytes, dataBits: frameBytes * 8, codedBits: 4 * data.length * d.bps,
    frameLen: preLen + cp + symbols * (nfft + cp),
  };
}

// ---------- the modes and their speeds ----------
export const MODES = {
  fsk: { kind: 'fsk', name: 'FSK', title: 'קליטה חלשה מאוד' },
  ofdm: { kind: 'ofdm', name: 'OFDM', title: 'קליטה רגילה' },
};

/**
 * All the speeds, slowest and most robust first. What people see is the mode and the level in it;
 * step (1-10) is the place in this list, for code that compares speeds across the modes.
 * netBps: message bits per second, after all the overhead.
 */
export const SPEEDS = [FSK.map(makeFsk), LEVELS.map(makeOfdm)].flatMap((list) => list.map((p, i) => {
  const mode = MODES[p.kind], level = i + 1;
  return {
    ...p, mode, level,
    step: (p.kind === 'ofdm' ? FSK.length : 0) + level,
    name: `${mode.name} ${level}`,
    title: `${mode.title}, מהירות ${level}`,
    code: mode.name[0] + level, // F1..F3, O1..O7: for the test tools
    frameSec: p.frameLen / SR,
    netBps: (p.blocks * p.block * 8 * SR) / p.frameLen,
    maxBytes: MAX_BLOCKS * p.block,
  };
}));
export const PROFILES = Object.fromEntries(SPEEDS.map((p) => [p.id, p]));
/** Place in SPEEDS (1-10) -> profile, within its ends. */
export const speed = (step) => SPEEDS[Math.max(1, Math.min(SPEEDS.length, step)) - 1];
/** The speeds of one mode, level 1 first. */
export const speedsOf = (kind) => SPEEDS.filter((p) => p.kind === kind);
/** 'O2' -> OFDM 2. */
export const byCode = (code) => {
  const p = SPEEDS.find((s) => s.code === code.toUpperCase());
  if (!p) throw new Error(`no speed ${code}: use F1-F3 or O1-O7`);
  return p;
};
export const DEFAULT = byCode('O2');

// Sync chirp of the FSK frames: sweep range (Hz).
export const CHIRP_F0 = 500;
export const CHIRP_F1 = 2500;
