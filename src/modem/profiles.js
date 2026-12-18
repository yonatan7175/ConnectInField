// Modem profiles: M-ary FSK with tones spaced at multiples of the symbol rate
// (orthogonal), so a receiver can measure each tone's energy independently.

export const SR = 8000; // the radio voice channel is < 4 kHz, so 8 kHz is plenty
export const AMP = 0.5; // tone amplitude: 6 dB of headroom before the radio's limiter
export const REF_RMS = AMP / Math.SQRT2;

// Frame layout (bytes): msgId(2) idx(1) count(1) len(1) payload(N) crc32(4).
// N is per profile (default 48). Measured with tests/experiment.html: shorter frames
// do NOT help against fading (FEC + interleaving over a long frame averages fades out)
// and always cost speed, so every profile uses 48.
export const HEADER_BYTES = 5;
export const CRC_BYTES = 4;
export const MAX_FRAMES = 255;

// Measured over the air (laptop speaker → iPhone mic, ~1 m, echoey room, Dec 2026):
// rooms echo for 10–50 ms at only 8–15 dB below the direct sound. Tones that alternate
// between groups ("hop") put that echo on tones the receiver is not choosing between,
// which cut symbol errors 4–8×. Tones stay in 600–2500 Hz, where speakers, phone
// mics and the radio's voice channel are all good. Old layouts (no groups, up to 2.5 kHz,
// 2 ms symbols) had 9–35% symbol errors in the same room; see README.
const DEFS = [
  {
    id: 'robust',
    name: 'חסין',
    he: 'Robust',
    M: 8, hop: 4, baud: 62.5, f0: 600, spacing: 62.5, chirpDur: 0.3,
    note: 'צלילים ארוכים ו-4 קבוצות תדרים. הכי עמיד לרעש ולהדים (0.5% שגיאות בבדיקה אמיתית). איטי.',
  },
  {
    id: 'normal',
    name: 'רגיל',
    he: 'Normal',
    M: 8, hop: 2, baud: 125, f0: 600, spacing: 125, chirpDur: 0.2,
    note: 'ברירת המחדל. עבד בכל הבדיקות האמיתיות בין מחשב לאייפון (2% שגיאות, מתוקן במלואו).',
  },
  {
    id: 'fast',
    name: 'מהיר',
    he: 'Fast',
    M: 4, hop: 2, baud: 250, f0: 600, spacing: 250, chirpDur: 0.15,
    note: 'פי 1.3 מרגיל, אבל על הקצה בחדר עם הדים (10% שגיאות). לתנאים טובים או לחיבור בכבל.',
  },
  {
    // OFDM (see ofdm.js): 156 data carriers × QPSK in 600–2000 Hz, 32 ms guard interval
    // against echo, pilots every 8 carriers for clock drift. ~5× Normal. Over the air
    // (laptop → iPhone, echoey room, Dec 2026): 20/20 frames, 0.8–3% errors before FEC;
    // 600–2000 Hz and the louder level beat 600–2400 Hz there. Needs ~15 dB more SNR than
    // Robust, so it is for good links, not the edge of range.
    id: 'turbo',
    name: 'טורבו',
    he: 'Turbo',
    kind: 'ofdm', nfft: 1024, cp: 256, fLo: 600, fHi: 2000, bps: 2, pilotEvery: 8, chirpDur: 0.18, payload: 200, rms: 0.25,
    note: '156 צלילים במקביל (OFDM), פי 5 מרגיל. לקשר טוב; בקצה הטווח או ברעש חזק עדיף רגיל או חסין.',
  },
];

/** Builds a full profile from its definition (exported for experiments). */
export function makeProfile(d) {
  if (d.kind === 'ofdm') return makeOfdmProfile(d);
  const payload = d.payload ?? 48;
  const frameBytes = HEADER_BYTES + payload + CRC_BYTES;
  const dataBits = frameBytes * 8;
  const codedBits = (dataBits + 6) * 2;
  const bitsPerSym = Math.log2(d.M);
  const sps = SR / d.baud;
  // hop = G tone groups used in turn (symbol s uses group s mod G): the echo of the last
  // G-1 symbols then falls on tones the receiver is not choosing between.
  const hop = d.hop ?? 1;
  const tones = Array.from({ length: d.M * hop }, (_, k) => d.f0 + k * d.spacing);
  const nSym = Math.ceil(codedBits / bitsPerSym);
  const chirpLen = Math.round(d.chirpDur * SR);
  const frameLen = chirpLen + nSym * sps;
  const frameSec = frameLen / SR;
  return {
    ...d,
    hop,
    payload,
    frameBytes,
    dataBits,
    codedBits,
    maxBytes: MAX_FRAMES * payload,
    bitsPerSym,
    sps,
    tones,
    nSym,
    chirpLen,
    frameLen,
    frameSec,
    rawBps: d.baud * bitsPerSym,
    netBps: (payload * 8) / frameSec, // payload bits per second, after all overhead
    band: [tones[0] - d.spacing / 2, tones[tones.length - 1] + d.spacing / 2],
  };
}

/**
 * OFDM: nfft-point symbols plus a cp-sample cyclic prefix, carriers between fLo and fHi,
 * bps = 2 (QPSK) or 1 (BPSK) bits per carrier. See ofdm.js.
 */
function makeOfdmProfile(d) {
  const payload = d.payload ?? 96;
  const frameBytes = HEADER_BYTES + payload + CRC_BYTES;
  const dataBits = frameBytes * 8;
  const codedBits = (dataBits + 6) * 2;
  const { nfft, cp } = d;
  const bps = d.bps ?? 2;
  const df = SR / nfft;
  const kLo = Math.ceil((d.fLo ?? 600) / df);
  const kHi = Math.floor((d.fHi ?? 2400) / df);
  const nc = kHi - kLo + 1;
  const symLen = nfft + cp;
  // Pilots: one carrier in pilotEvery (and the last one) carries a known value always.
  const pe = d.pilotEvery ?? 8;
  const isPilot = Array.from({ length: nc }, (_, c) => pe > 0 && (c % pe === 0 || c === nc - 1));
  const pilots = [], dataIdx = [];
  for (let c = 0; c < nc; c++) (isPilot[c] ? pilots : dataIdx).push(c);
  const ndc = dataIdx.length;
  const nOfdm = Math.ceil(codedBits / (ndc * bps));
  const chirpLen = Math.round(d.chirpDur * SR);
  // Silence after the chirp: the (louder) chirp's echo must die out before the reference.
  const gap = d.gap ?? cp;
  const frameLen = chirpLen + gap + (1 + nOfdm) * symLen;
  const frameSec = frameLen / SR;
  const tones = Array.from({ length: nc }, (_, c) => (kLo + c) * df);
  const baud = (ndc * SR) / symLen; // data constellation points per second
  return {
    ...d,
    kind: 'ofdm',
    M: 1 << bps,
    hop: 1,
    bps,
    bitsPerSym: bps,
    payload,
    frameBytes,
    dataBits,
    codedBits,
    maxBytes: MAX_FRAMES * payload,
    kLo,
    nc,
    symLen,
    gap,
    nOfdm,
    pilots,
    dataIdx,
    isPilot,
    ndc,
    sps: symLen,
    nSym: nOfdm * ndc,
    baud,
    spacing: df,
    f0: tones[0],
    tones,
    chirpLen,
    frameLen,
    frameSec,
    rawBps: baud * bps,
    netBps: (payload * 8) / frameSec,
    band: [tones[0] - df / 2, tones[nc - 1] + df / 2],
  };
}

export const PROFILES = Object.fromEntries(DEFS.map((d) => [d.id, makeProfile(d)]));
export const PROFILE_LIST = DEFS.map((d) => PROFILES[d.id]);

// Sync chirp sweep range (Hz).
export const CHIRP_F0 = 500;
export const CHIRP_F1 = 2500;
