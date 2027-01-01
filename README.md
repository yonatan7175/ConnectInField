# פסקול (Paskol): sending small files over a מ.ק 624 radio as sound

A phone app and a laptop lab for the data-over-radio modem: encode a message, turn it
into tones, pass it through a 624 (real or simulated), decode it, and see every step.

The app opens in **field mode**, the simple version for soldiers. The **development
mode** switch at the bottom of every page (kept on the device; `?dev` opens it once)
turns on the full lab described below.

## Run

```bash
./serve.sh          # then open http://localhost:8642
./tests/run.sh      # modem self-tests in headless Chrome (server must be running)
python3 tools/build.py && python3 tests/offline_check.py   # installable offline app, see below
tests/run.sh 'tests/links.html?links=20'                   # every speed on random links: the modem's exam
```

## Field mode (default)

Two pages, everything real (speaker and microphone, no simulation). `src/ui/field.js`.

| Page | What is on it |
|---|---|
| **📤 שליחה** | The message (sick list / text / small file; the draft is kept on the device, blank rows are skipped, a personal number that is not 7 digits is flagged); the **radio channel** (1–10) and a choice with the air time of *this* message under each: **normal reception** (OFDM, speeds 1–7) or **very weak reception** (FSK, speeds 1–3), each with its own speed slider; one big **שדר** button with a progress bar; then the message code and "the receiver asked for N more" (sends N new parts) |
| **📥 קליטה** | One big **listen** button; a microphone level bar; receive progress; the sentence to say over the radio when parts are missing or nothing could be decoded; received messages (kept on the device, last 30) with **copy** (a sick list copies as a tab-separated table); the speed to use for the next message |

**Mode and speed per radio channel:** the app remembers the mode, and the speed in each mode, for each of
the 10 channels, on the device only. When the receiver asks for more parts, that channel drops one speed
for the next message, within the same mode: very weak reception is always the user's choice. The
channel number is only a memory key: it is never transmitted, and it says nothing about how to send,
because the ~3 kHz voice path is the same on every channel. What differs is noise and interference.

Fixed in field mode: repair frames 25%, warm-up 400 ms (changed only in development mode). Also:
the screen is kept awake while sending or listening (Wake Lock), iPhone audio plays even with
the silent switch on (`navigator.audioSession`), the microphone monitor skips its spectrum
and graphs (battery), and no simulation runs at start-up.

## Development mode pages

| Page | For |
|---|---|
| **1 · Send** | Write a message, pick a speed (FSK 1–3 or OFDM 1–7) and distance, send, read the result in plain words |
| **2 · Channel lab** | Every channel setting + the full timeline, symbol inspector and spectrum: *why* it failed |
| **3 · Compare** | Sweep any setting and compare the speeds |
| **4 · Live audio** | Live microphone: pressure over time, oscilloscope, frequency histogram, waterfall; record & decode; play on speakers |
| **? מדריך** | Full user guide in Hebrew, from zero |

### Real test between two laptops

`./serve.sh --lan` on the **receiver** (browsers allow the microphone only on localhost/https), open `http://localhost:8642/#live` there and press Listen. On the sender open the printed LAN address, choose **שידור אמיתי ברמקול** on the Send page and send. The receiver (`src/modem/stream-receiver.js`) listens continuously, recognises every speed, and says how many more parts to ask for.


## Installable offline app (phones)

The same page, built as an installable web app (PWA): after one visit it is stored on the phone
and opens from a Home Screen icon with **no internet and no laptop**, microphone included. One
code base for iPhone and Android, no app store.

```bash
python3 tools/build.py            # -> dist/  (add --zip for sheteh-app-<version>.zip)
python3 tests/offline_check.py    # headless Chrome: install, go offline, send + decode, update
```

* `tools/build.py` follows every file the app loads from `index.html` (imports, the receiver
  worker, the capture worklet), copies them with the manifest and icons from `pwa/` to `dist/`,
  and writes `dist/sw.js` with the exact file list. The version is a hash of the files, so phones
  are offered an update only when something changed. The source `index.html` is not touched, so
  `./serve.sh` stays cache-free for development.
* Updates download in the background and are applied only when the user taps **עדכן עכשיו**,
  never in the middle of a transmission.
* **CI** (`.github/workflows/build.yml`): on every push it runs the unit tests and the offline
  check, and uploads the built app as the artifact `sheteh-app-<version>`. On a push to `main` of a public
  repository it also publishes to GitHub Pages, once Settings → Pages → Source is set to
  "GitHub Actions" (Pages on a private repository needs a paid plan).
* **Installing:** open https://yonatan7175.github.io/ConnectInField/ on the phone (published by the CI from `main`), then
  Safari → Share → Add to Home Screen (Android: Chrome → Install app). Internet is needed only for
  this first visit and for updates. Any https host works the same way, e.g. the dev server's
  `/dist/` behind `tailscale serve`.
* Why not an APK/IPA: an iPhone can't install an app file without an Apple developer account and
  signing on a Mac. An Android APK (e.g. via Capacitor) is possible later if a phone must get the
  app with no network at all, passed around as a file.
* Icons: `python3 tools/make_icons.py` (needs Pillow) redraws `pwa/*.png`.

## Layout

| Path | What |
|---|---|
| `src/modem/` | The modem. No UI code, so it can be reused on phones. |
| `profiles.js` | The two modes and their speeds: every number that defines them is here |
| `message.js` / `frame.js` | Message → compact bytes → blocks (+ repair blocks) → frames with a CRC, and back |
| `erasure.js` | Reed-Solomon across blocks: any k of them rebuild the message |
| `fec.js` / `ldpc.js` | Error correction inside a frame: K=7 convolutional code + Viterbi (FSK), LDPC (OFDM); CRC-32, interleaver, scrambler |
| `modulator.js` / `ofdm.js` | Bytes → sound: warm-up tone and FSK / OFDM |
| `demodulator.js` | Finds the frames in a recording |
| `fsk-demod.js` / `ofdm-demod.js` | Decodes one frame |
| `stream-receiver.js` / `rx-worker.js` | Live listening: continuous search in a Web Worker, puts messages together |
| `linkquality.js` | How good the link is, and which speed to use next |
| `src/channel/` | The 624 channel simulator (FM threshold, squelch, fading, noises...) |
| `src/ui/` | The UI: `app.js` = the lab and the mode switch, `field.js` = field mode, `live.js` = live microphone monitor, `editor.js` = message editor |
| `tests/links.js` | Random links: another pair of phones, radios, places and noises for every seed |
| `tools/radio.py` + `tests/radio*` | Tests through real radios, see below |

## The two modes and their speeds

Two separate modes, each with a scale that starts at 1: **FSK 1–3** for very weak reception and **OFDM 1–7**
for normal reception. The numbers of the two are not related. The receiver recognises mode and speed by
itself. In the code, `SPEEDS` in `profiles.js` lists all ten, slowest first: `kind` and `level` are what people
see, `step` (1–10) is the place in that list. The test tools call them F1–F3 and O1–O7.

| Speed | Signal | Bits per tone | Data share | Frame | Net bit/s | Needs SNR |
|---|---|---|---|---|---|---|
| **FSK 1** | FSK, 8 tones × 4 groups | 3 | 49% | 48 B, 5.23 s | 73 | −6 dB |
| **FSK 2** | FSK, 16 × 2 | 4 | 49% | 48 B, 4.00 s | 96 | −5 |
| **FSK 3** | FSK, 8 × 2, tones half as long | 3 | 49% | 48 B, 2.66 s | 144 | −4 |
| **OFDM 1** | OFDM, every bit sent 4 times | 2 | 12.5% | 135 B, 2.25 s | 480 | −2 |
| **OFDM 2** (default) | OFDM, every bit sent twice | 2 | 25% | 135 B, 1.16 s | 931 | −1 |
| **OFDM 3** | OFDM | 2 | 50% | 135 B, 0.62 s | 1753 | 1 |
| **OFDM 4** | OFDM | 4 | 48% | 270 B, 0.62 s | 3506 | 6 |
| **OFDM 5** | OFDM | 4 | 72% | 405 B, 0.62 s | 5260 | 9.5 |
| **OFDM 6** | OFDM | 6 | 64% | 540 B, 0.62 s | 7013 | 12.5 |
| **OFDM 7** | OFDM | 6 | 79% | 675 B, 0.62 s | 8766 | 15.5 |

FSK 1 and FSK 3 are the signals of the earlier Robust and Normal, so old app versions still
understand those two. The earlier Fast (192 bit/s) and Turbo (411 / 750 / 1201) are gone.

**OFDM 1–7** are one signal with seven fillings, so there is one modulator, one receiver and
one preamble to search for. A frame is a 72 ms preamble and 4, 8 or 16 symbols of 136 ms.

- **Band 400–2800 Hz**, 309 carriers 7.8 Hz apart, 288 with data. Over 300 random links this can carry
  38% more than the 600–2000 Hz of the old Turbo. 300–3200 Hz would add only 5% more, and depends on
  how wide the particular radio is.
- **Symbol 128 ms, guard 8 ms.** The old 32 ms guard would cost 14%, and 16 ms 5% (150 links).
  Symbols half as long lose 5%, and twice as long gain only 1%.
- **Preamble = reference:** a known chirp on every other carrier, as loud as the data. It marks the
  start and shows what the path does to each frequency, so no separate reference symbol is needed.
- **Pilots:** 1 carrier in 16 is a known value. They track the clocks, and their signs name the speed.
- **LDPC** instead of the convolutional code: at the same rate 1/2 it needs about 2.5 dB less signal.
- **Receiver that learns from its own decoding:** when a frame fails, the bits that are already fairly
  certain become more known values, the path and noise estimates improve, and it tries again (up to 5 times).
- **Loudness:** OFDM 4–7 are sent 3 dB weaker than 1–3, because the radio distorts loud sound and
  4–6 bits per tone do not forgive it.

**FSK 1–3** send one tone at a time. *Alternating tone groups* put the echo of the previous tone on
frequencies the receiver is not listening to. The receiver weighs each bit by how sure it is, and tries
a second, simpler decision rule when the first fails the CRC.

**Parts, not frames.** A message is cut into blocks (48 B in FSK, 135 B in OFDM) plus
Reed-Solomon repair blocks. Any k different blocks rebuild a k-block message, so the receiver only
says "send 2 more". All OFDM speeds share the block size, so a message can be completed at a slower
speed than it started with.

## Which speed to use

`src/modem/linkquality.js`. After every transmission the receiver says which speed to use next.

- **One measure:** SNR in the OFDM band, where noise, distortion and late echo all count. Every OFDM
  frame measures it, even one that did not decode. After FSK it comes from the warm-up tone, which does
  not show distortion, so from there it recommends OFDM 2 at most.
- **`NEEDS`:** on 480 random links, 90% of those that measured this SNR delivered every frame at that
  speed. The recommendation keeps 2 dB more than that: a failed message costs more time than a slightly slower one.
- **Nothing arrived at all:** choose קליטה חלשה מאוד (FSK 1) and send again; the receiver then says how far to go up.

## How it was tested

Every design choice was made on `tests/links.js`: random simulated links whose ranges are guesses at
what is out there, **not** fitted to our radios. Recordings from the field were used only afterwards,
as a check. The new speeds have **not been sent through real radios yet**.

**Frames that arrived, 300 new links of each kind** (none used during design):

| Links | FSK 1 | 2 | 3 | OFDM 1 | 2 | 3 | 4 | 5 | 6 | 7 | Following the recommendation after a message at OFDM 2 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| `radio` | 100% | 100% | 100% | 99% | 99% | 93% | 76% | 51% | 30% | 16% | 99% of frames, 3126 bit/s on average |
| `near` | 100% | 100% | 100% | 99% | 99% | 93% | 73% | 48% | 26% | 11% | 100% of frames, 2856 bit/s on average |
| `room` | 100% | 100% | 100% | 100% | 100% | 100% | 100% | 96% | 60% | 17% | 100% of frames, 4605 bit/s on average |
| `hard` | 73% | 71% | 53% | 48% | 30% | 12% | 0% | 0% | 0% | 0% | 73% of frames, 185 bit/s on average |

`radio` = phones held close to the radios, `near` = more echo, `room` = no radio, 1 m apart, `hard` = weak signal.

**Whole deliveries, old app against new, on the same links:** one message at the default speed, then the
recommended speed; the next message is timed until complete, with 10 s for every "send N more".

| Links (300 each) | 240 B, old → new | 2000 B, old → new |
|---|---|---|
| `radio`, `near` | 14.5 → **1.7 s** | 106 → **6.7 s** |
| `room` | 6.9 → **1.7 s** | 28 → **4.8 s** |
| the 624 simulator, 0.5–9 km, all kinds of noise | 14.5 → **1.7 s** | not run |
| `hard` | 37.1 → 37.1 s (mean 39 → 32 s) | not run |

Medians. Everything was delivered, except on `hard`: 76.7% of the messages with both apps, so on very weak
links the new one is no more reliable. On 3% of the radio links the new app was not faster.

**Rebuilt from the field recordings:** the path, noise and distortion of real transmissions were measured
and applied to the new signal. Frames that decoded: FSK 1 90%, FSK 3 93%, OFDM 1 92%, 2 91%, 3 84%, 4 36%, 5 26%,
6 14%, 7 0%; the old Normal 93%, Fast 89%, Turbo (750 bit/s) 63%. So OFDM 3 is 2.3 times faster than the
old Turbo and more reliable. While the link was at its best, 7 and 8 passed 45 and 43 of 48 frames. Later the
same radios at the same place were 5–7 dB worse, which is why the recommendation matters as much as the speeds.

**The same check on 8 recordings without radios** (laptop → iPhone, 1 m; one of them unusable): OFDM 1–2 about 80%,
6 85%, 7 58%, 8 none; the old Normal and Fast 79%, Turbo 74%. So the simulated `room` links above are too kind to
OFDM 4 and 5. A longer guard (up to 24 ms) did not help OFDM 5.

## What real radios showed (one pair, 500 m, Dec 2026)

- 650–3000 Hz pass well; below 500 Hz is weak.
- Above a fairly low level the radio gets hardly any louder, only more distorted.
- Echo is 19 dB down after 5 ms and 36 dB after 15 ms (phones held against the radios).
- The clocks of the two phones differed too little to matter.
- The level of a steady tone moved by up to 6 dB.
- 30–50 ms were lost after pressing PTT, from the few presses that measured it. The warm-up is 400 ms.
- Not measured: range, squelch, other radios.

## Model assumptions of the 624 simulator

- Range → CNR: calibrated so 8 km (2 W) / 20 km (15 W) sits just above the FM threshold, with path-loss exponent 3.5.
- Audio pass band 300–3000 Hz, flat. Real radios have pre-/de-emphasis (see the "tilt" slider).
- Squelch closes below 4 dB CNR. The real squelch setting is unknown.

## Radio test loop (two phones + two real מ.ק)

One phone plays, the radios carry the sound, the other phone records, the laptop analyzes.

1. `./serve.sh` on the laptop, reachable by https (e.g. `tailscale serve`; phones allow the microphone only on https).
2. Open `/tests/radio.html?phone=a` on one phone and `?phone=b` on the other, and tap the green button once.
3. `tools/radio.py phones`, then `tools/radio.py run sound|speeds|message|leak --label "..."`.
   The sending phone shows when to press and release PTT.
4. `tools/radio.py compare RUN RUN`: phone to phone against through the radio = the radio alone.
   `--speeds O2,O4,F1` picks speeds, `run probe` estimates how many bit/s the link could carry, and
   `--sim '{"rangeKm":8}'` runs a test through the simulator, without phones.
5. `tools/radio.py session tests/radio/session.json` = the short series that should confirm the ten
   speeds on real radios. The phones show the instructions; `--from N` resumes.
6. `tools/radio.py freemode` opens the normal app on both phones with a recorder behind it, and
   `tools/radio.py free` reports what was sent, heard and decoded.

Signals: `tests/radio/signals.js`. Analysis: `tests/radio/analysis.js`. Runs are kept in `captures/` (not in git).

## Earlier findings (still used)

- **Frame size** (simulated fading and dropouts): FSK frames of 32, 24 and 16 B never got more messages
  through than 48 B, and were slower.
- **Repair blocks:** 25% costs about 3 s on a good link and saves 10–17 s on bad ones, counting 10 s for
  every "send more" exchange (240 B at the old Normal speed).
- **Squelch** (simulated): with it on, everything fails at about 9–10 km. With it off, FSK 1 reached about 16 km.
- **Echo in a room, 1 m, laptop → iPhone** (measured): 8–15 dB below the direct sound for the first 25 ms,
  still −20 dB at 60 ms. Alternating tone groups cut symbol errors there from 9–18% to 0.5–2%.
- **Soft decisions for FSK:** weighing every bit by the noise of its own tone and moment let FSK 1 and FSK 3
  work with 3–6 dB more noise on real recordings.
- **On phones:** capture in an AudioWorklet and decoding in a Web Worker, so no audio is lost while decoding.

Sources: Codec2/FreeDV data modes (OFDM + LDPC), ggwave (multi-tone FSK + Reed-Solomon),
Olivia/FT8 (slow FSK for weak signals), HARQ literature ("send more" instead of "send again").
