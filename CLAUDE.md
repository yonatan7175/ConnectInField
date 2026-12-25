# Sheteh / ConnectInField

Sends small files as sound over a מ.ק 624 voice channel. Architecture, modes and past findings: `README.md`.

## Rules
- This repo is public. Never write personal details, computer or Tailscale host names, test places or
  radio frequencies in tracked files. Recordings stay in `captures/` (gitignored).
- UI text is in Hebrew (RTL).
- Say so when a different approach is better; discuss test results with the user before changing the modem.

## Current stage: first tests through real מ.ק radios
The loop: Claude plays test sounds and messages on one phone, the user carries them through two מ.ק,
the other phone records, Claude shows the result, we discuss it, improve the algorithm, and repeat.
Hardware: two iPhones, two מ.ק, built-in speakers and mics (no handset or cable).

### Status (2026-12-25)
- Built: `tests/radio.html` (phone page), `tests/radio/signals.js` (sounds), `tests/radio/analysis.js`,
  `tests/radio-gen.html`, `tests/radio-analyze.html`, `tools/radio.py` (driver).
- Checked: simulator runs; the full loop in both directions with two desktop browsers and a fake mic;
  on one real iPhone, separately: remote recording, upload and playback.
- The user sent messages through real מ.ק radios with the normal app: Normal, Fast and Turbo worked
  (no recordings, conditions not noted). `tools/radio.py` has not been run through a radio yet.
- Added after that: field-mode slider for the number of FSK frequencies; not yet tried on a radio.
- RF channel facts: 30–88 MHz in 25 kHz steps = 2320 channels, 10 is probably the presets. The app only
  reaches the ~3 kHz audio path, so the channel number does not tell the modem how to send. At the user's request Turbo has a channel
  input (1–10), used only to remember which Turbo level (1 / 2 / 4 bits per frequency) worked there.
- Safari does not report whether its auto gain and noise suppression are off (agc/ns = None);
  check it with the rising-volume part of the `sound` test.

### Next session
Dev server running (`./serve.sh`), https address from `tailscale serve status`, phones on
`/tests/radio.html?phone=a` and `?phone=b`, green button tapped on each. Then:

1. `tools/radio.py phones`: both must be ready
2. `tools/radio.py run sound --label "no radio"` and `run speeds --label "no radio"`, phones ~20 cm apart
3. `tools/radio.py run leak`: phones in separate rooms, no PTT; nothing may be heard
4. `tools/radio.py run sound --label "radio, close"`, then `compare` it with the no-radio run
5. `tools/radio.py run speeds --label "radio, close" --reps 3`
6. `tools/radio.py run message --label "radio, close"`

`run` waits for the user to tap התחל on the sending phone (up to 15 min), so run it in the background.
Keep phone positions and volumes the same between runs, and put them in the label.

Later: tune the modem and simulator offline on the recordings (keep some aside for checking), test old
against new with `--defs`, then distance with squelch on and off, then real use of the normal app.
What to look for: the profiles were tuned for room echo at 1 m; through the radio, limiting,
distortion and noise may matter more. Turbo is most at risk.

## Commands
- `./serve.sh`: dev server on port 8642
- `tests/run.sh`: unit tests (server must be running)
- `python3 tools/build.py && python3 tests/offline_check.py`: installable app
- `tools/radio.py --help`: radio tests
