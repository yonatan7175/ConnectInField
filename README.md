# Sheteh Lab: sending small files over a מ.ק 624 radio as sound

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
# experiments (~2 min each):
#   /tests/experiment.html?set=easy|hard&trials=8          frame size
#   /tests/repair-experiment.html?profile=normal&trials=10  repair frames, full delivery incl. resends
```

## Field mode (default)

Two pages, everything real (speaker and microphone, no simulation). `src/ui/field.js`.

| Page | What is on it |
|---|---|
| **📤 שליחה** | The message (sick list / text / small file; the draft is kept on the device, blank rows are skipped, a personal number that is not 7 digits is flagged); 4 speed buttons with the air time of *this* message under each; one big **שדר** button with a progress bar; then the message code and "the receiver asked for N more" (sends N new repair frames) |
| **📥 קליטה** | One big **listen** button; a microphone level bar; receive progress; the sentence to say over the radio when frames are missing; received messages (kept on the device, last 30) with **copy** (a sick list copies as a tab-separated table); the next-profile recommendation |

Fixed in field mode: repair frames 25%, warm-up 400 ms (changed only in development mode). Also:
the screen is kept awake while sending or listening (Wake Lock), iPhone audio plays even with
the silent switch on (`navigator.audioSession`), the microphone monitor skips its spectrum
and graphs (battery), and no simulation runs at start-up.

## Development mode pages

| Page | For |
|---|---|
| **1 · Send** | Write a message, pick speed and distance, send, read the result in plain words |
| **2 · Channel lab** | Every channel setting + the full timeline, symbol inspector and spectrum: *why* it failed |
| **3 · Compare** | Sweep any setting and compare the 3 speeds |
| **4 · Live audio** | Live microphone: pressure over time, oscilloscope, frequency histogram, waterfall; record & decode; play on speakers |
| **? מדריך** | Full user guide in Hebrew, from zero |

### Real test between two laptops

`./serve.sh --lan` on the **receiver** (browsers allow the microphone only on localhost/https), open `http://localhost:8642/#live` there and press Listen. On the sender open the printed LAN address, choose **שידור אמיתי ברמקול** on the Send page and send. The receiver (`src/modem/stream-receiver.js`) listens continuously, tries every profile, and shows which frames to ask for again.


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
  check, and uploads the built app as the artifact `sheteh-app-<version>`. Optional GitHub Pages
  to GitHub Pages runs on every push to `main` of a public repository, once Settings → Pages →
  Source is set to "GitHub Actions" (Pages on a private repository needs a paid plan).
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
| `profiles.js` | Robust / Normal / Fast (M-FSK) and the frame size |
| `fec.js` | CRC-32, K=7 convolutional code + soft Viterbi, interleaver, scrambler |
| `frame.js` | Frame packing: msgId, idx, count, len, 48 B payload, CRC |
| `modulator.js` / `demodulator.js` | Tones and chirp sync / sync search, timing, equalization, decoding |
| `message.js` | Compact sick-list encoding, Hebrew 1-byte code page, deflate, reassembly |
| `src/channel/` | The 624 channel simulator (FM threshold, squelch, fading, noises...) |
| `src/ui/` | The UI: `app.js` = the lab and the mode switch, `field.js` = field mode, `live.js` = live microphone monitor, `editor.js` = message editor |

## Model assumptions (to check against a real 624)

- Range → CNR: calibrated so 8 km (2 W) / 20 km (15 W) sits just above the FM threshold, with path-loss exponent 3.5.
- Audio pass band 300–3000 Hz, flat. Real radios have pre-/de-emphasis (see the "tilt" slider).
- Squelch closes below 4 dB CNR. The real squelch setting is unknown.

## Findings so far (simulation)

- **Frame size:** 48, 32, 24 and 16 B frames were compared under fading and dropouts
  (`tests/experiment.html`). Shorter frames never improved the success rate
  meaningfully and always reduced speed. Kept at 48 B.
- **Fading:** Robust is no better than Normal against fading; Normal is about 2.5× faster.
  Robust's advantage is a weak signal with the squelch off.
- **Squelch:** with the squelch on, everything fails at about 9–10 km. With it off, Robust reached about 16 km.
- **Repair frames** (Reed-Solomon across frames, `src/modem/erasure.js`): any k of the
  k+m frames rebuild the message. This measured full delivery time for 240 B, including resend rounds
  with a 10 s voice turnaround (`tests/repair-experiment.html`). Normal profile:

  | repair | edge 8 km | 10 km slow fade | 11 km fading | 12 km fast fade | 20 dropouts/min |
  |---|---|---|---|---|---|
  | 0% | 12.0 s | 32.3 s | 37.7 s, some never | 38.7 s | 17.4 s |
  | 25% | 14.8 s | 20.9 s | 21.3 s | 30.3 s | 14.8 s |
  | 100% | 21.0 s | 21.0 s | 21.0 s | 24.3 s | 21.0 s |

  Default set to 25%: it costs about 3 s on a good link and saves 10–17 s on bad ones.
  With Fast + 25%, it was as good as or better than Normal in every scenario tested (7.8 s at the edge of range),
  so **Fast + 25% repair is the default**. Exception: very weak signals with the squelch off (beyond ~10 km), where Robust is better.

## Over-the-air results (laptop speaker → iPhone mic, ~1 m, Dec 2026)

A remote test mode (`?remote=sender` / `?remote=receiver`, driven by `tools/remote.py`, with
`tests/gen.html` and `tests/analyze.html`) let us play test transmissions and analyze the phone's
recordings. **It has been removed from the app** (no polling, no reports, no orange banner). To use it
again for a test session (the patch no longer applies cleanly; for radio tests use the loop below): `patch -p1 < tools/remote-mode.patch` (and `patch -R -p1 < …` to take it
out again). `tools/remote.py` and `tests/gen.html … play` need it; the analysis pages
(`analyze`, `evalreal`, `calib`) work on recordings already in `captures/` without it.

* The room echoes strongly: 8–15 dB below the direct sound from 1 ms to ~25 ms, still −20 dB at 60 ms.
  The laptop speaker → iPhone path also loses 20–35 dB above ~2.2 kHz.
* Old profiles failed: Fast (4-FSK, 2 ms symbols, tones to 2.25 kHz) 35% symbol errors, 0 frames;
  Normal 9–18%; Robust 14%.
* **Alternating tone groups** (`hop`: symbol *s* uses tone group *s mod G*) move the echo of the
  previous symbols onto tones the receiver ignores. Measured symbol errors, 5 frames each:
  8 tones × 4 groups @ 62.5 baud **0.45%**, 8 × 2 @ 125 baud **2.1%**, 4 × 2 @ 250 baud 10%.
  These are now Robust / Normal (default) / Fast. 21/21 frames arrived with the app's profiles.
* A decision-directed echo canceller helps with 8+ tones and hurts with 4, so it runs only for M ≥ 8.
* The simulator's "air" coupling was recalibrated to this room (reverbDb ≈ −10 for a room at 1 m).
* Mic capture now uses an AudioWorklet and decoding runs in a Web Worker: no audio gaps on the phone.

## Radio test loop (two phones + two real מ.ק)

One phone plays, the radios carry the sound, the other phone records, the laptop analyzes.

1. `./serve.sh` on the laptop, reachable by https (e.g. `tailscale serve`; phones allow the microphone only on https).
2. Open `/tests/radio.html?phone=a` on one phone and `?phone=b` on the other, and tap the green button once.
3. `tools/radio.py phones`, then `tools/radio.py run sound|speeds|message|leak --label "..."`.
   The sending phone shows when to press and release PTT.
4. `tools/radio.py compare RUN RUN`: phone to phone against through the radio = the radio alone.
   `--defs FILE.json` compares candidate profiles, interleaved. `--sim '{"rangeKm":8}'` runs a test through the simulator.

Signals: `tests/radio/signals.js`. Analysis: `tests/radio/analysis.js`. Runs are kept in `captures/` (not in git).

## Round 2: research-driven improvements (Dec 2026)

Tools: `tests/evalreal.html` (a real phone recording + controlled noise / bursts / dropouts,
many seeds), `tests/ofdmsim.html` (profiles × simulated conditions), `tests/simdiag.html`
(old vs new receiver frame by frame), `tests/gen.html` + `tools/remote.py play` (over the air).

1. **Maximum-likelihood soft metric for FSK** (`mlSoft` in demodulator.js). Per tone: learned
   signal strength and noise (median, smoothed across neighbouring tones); per symbol: noise
   bursts and the amplitude envelope; a "blank symbol" prior; silent symbols → erasures.
   Real recordings + white noise: Robust works at −3 dB (was 0), Normal at 0 dB (was 6),
   Fast at 3 dB (was 12); big gains with babble, engine, dropouts + noise.
   On simulated FM at the edge of range the classic metric was better, so every frame that
   fails the ML metric is decoded again with the classic one; the CRC picks the right one.
   Result: ≥ the old receiver everywhere tested.
2. **Turbo profile: OFDM** (ofdm.js). 1024-point symbols + 256-sample (32 ms) cyclic prefix,
   180 carriers in 600–2000 Hz, QPSK, a pilot every 8 carriers (clock drift), a silence after the
   chirp (its echo hid the reference symbol), iterative channel estimation (re-encode Viterbi
   output, re-estimate, decode again). 750 bit/s net = 5× Normal. Over the air laptop → iPhone in
   the echoey room: 20/20 frames, 0.8–3% raw errors. Needs ~15 dB more SNR than Robust.
   Wider band (to 2400 Hz) was worse over the air: the speaker → mic path loses the highs.
3. **"Send N more"** instead of "send frames 3, 7": the Reed-Solomon erasure code makes new
   repair rows on request (rows up to 255); any k distinct rows rebuild the message, so the
   receiver only says a number, and new frames are useful even if some of them are lost too.

Research sources: Codec2/FreeDV data modes (OFDM + LDPC, DATAC1 980 bit/s in 1.7 kHz);
ggwave (multi-tone FSK + Reed-Solomon, ~8–16 B/s); Olivia/FT8 (MFSK + strong FEC, weak signals);
HARQ literature (soft combining / incremental redundancy ≈ 3 dB per retransmission).

## Number of FSK frequencies (field-mode slider)

Each FSK speed can choose every tone from fewer or more frequencies (`M_CHOICES` in profiles.js):
robust and normal 4 / 8 / 16, fast 2 / 4 / 8. Symbol length, chirp and the 600–2600 Hz band stay
the same (M × hop is constant), so more frequencies = more bits per tone, but fewer alternating
groups against echo. The receiver detects the variant by itself; app versions from before the
slider decode only the default values.

**Turbo** uses the slider for bits per frequency: 1 (BPSK, 411 bit/s net), 2 (QPSK, 750, default) or
4 (16-QAM, 1201). The user picks the radio channel (1–10) and the level is remembered per channel on
the device; when the receiver asks for more frames, that channel's level drops one step for the next
message. The channel number is only a memory key: the audio path is the same on every channel, and
the number is never transmitted. In simulation 16-QAM works on clean links and fails first on bad ones
(`tests/ofdmsim.html?only=turbo,turbo-1,turbo-4`). No level but the default has been tried on a radio.

Net bit/s: robust 50 / 73 / 96, normal 99 / 144 / 188, fast 100 / 192 / 278. Simulated
(`tests/tones-sweep.html`): all deliver nearly everything except in strong echo (−6 dB), where only
the robust variants and normal-4 got all frames. Receiver load on a desktop: about 1.7× the mean
of the default profiles alone, worst pass 0.38 s per 1.5 s. Not yet measured on a phone.

## Link quality and profile recommendation

`src/modem/linkquality.js`. The receiver (live page and Send-page simulation) tells which
profile to use for the next message.

- **SNR from the warm-up tone** (`warmupSnr`): the spectrum around a steady tone is pure
  noise (its echo is the same tone), so this works for every profile. Accurate to ~1 dB
  (unit test with known white noise).
- **Thresholds** (`NEEDS`): warm-up SNR where each profile still delivers ≥ 90% of frames,
  worst of white / babble / engine noise added to real laptop → iPhone recordings
  (`tests/calib.html`): Turbo 19, Fast 9, Normal 3, Robust 0 dB; +3 dB margin.
- **Fades** (`fadeStats`): from the frames' own estimates — a frame ≥ 4 dB below the others
  or squelch-muted symbols → no Turbo; the worst frame's drop lowers the SNR used.
  Only frames that are whole in the analysis window count (a frame decoded before its
  end arrived looked like a fade on the phone).
- **Lost frames**: > 20% → one step slower; > 5% → never faster than now.
- Checked against the radio simulator (`tests/recsim.html`, 14 conditions × 3 seeds):
  23 right, 17 too slow (conservative on purpose), 2 borderline (recommended profile
  got 89–90% of frames). Over the air in the room all four profiles reported 23–29 dB →
  Turbo, which matches Turbo's real 100% there.
- To re-calibrate on a real 624: record transmissions of all profiles (`tests/gen.html`
  + `tools/remote.py play`), then `tests/calib.html?runs=...`.
