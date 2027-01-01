# פסקול (Paskol)

The app's name since 2027-01-01. The old names stay where changing them would break something: the repo and site
address (`ConnectInField`), and internal keys such as `sheteh.field.*` (data saved on phones) and the `sheteh-` cache.

Sends small files as sound over a מ.ק 624 voice channel. Architecture, the two modes and all results: `README.md`.

## Rules
- This repo is public. Never write personal details, computer or Tailscale host names, test places or
  radio frequencies in tracked files. Recordings stay in `captures/` (gitignored).
- Commit and push only when the user says so: a push to `main` updates the public app for everyone.
  First scan everything that goes out for personal details, and commit with the GitHub noreply address.
- UI text is in Hebrew (RTL).
- Say so when a different approach is better; discuss test results with the user before changing the modem.
- As fast as possible, but keep the algorithm clean, and do not overfit to one pair of radios: choose
  parameters on random links (`tests/links.js`), use field recordings only to check, and always say
  which numbers are simulated.

## Where things stand (2027-01-01)
**The new modem is finished, tested on the computer and published (2027-01-01, at the user's request). It has
never been decoded on an iPhone or sent through real radios.**

- Unit tests and the offline check passed on 2027-01-01.
- Every phone must tap עדכן עכשיו: older versions understand only FSK 1 and FSK 3.

### What was done, 2026-12-24 to 27
1. **Radio test loop:** Claude plays sounds and messages on one phone, the user carries them through two מ.ק,
   the other phone records, the laptop analyzes; we discuss, improve, repeat. `tests/radio.html`, `tools/radio.py`.
   Hardware: two iPhones, two מ.ק, built-in speakers and mics (no handset or cable).
2. **Radio channel field (1–10)**, asked for by the user. It is only a memory key: the app remembers the
   speed per channel. It cannot make sending faster, because the voice path is the same on every channel.
3. **Field test** with the old modem (500 m, one pair of radios, 2026-12-25). Findings: README, "What real
   radios showed". Recordings: `captures/radio-1225-*`; the old modem and its test sets: `captures/old-modem/`.
4. **New modem:** two separate modes, each with its own speed scale from 1 (the user's decision, 2027-01-01):
   **FSK 1–3** = "קליטה חלשה מאוד", **OFDM 1–7** (with LDPC) = "קליטה רגילה"; 73–8766 bit/s. Never show people one
   scale of 1–10: that is only `step` in the code. Older versions understand only FSK 1 and FSK 3.
5. Removed 18 test pages and tools that worked only with the old modem (still in git history).

## Next steps, in order
1. **Two iPhones side by side, no מ.ק.** The public app, updated until both modes show a slider from 1.
   Phones close together, OFDM 2, 3, 4, then 5.
   - What to check: messages arrive, and appear soon after the sound ends. On the laptop the live receiver
     needs under 0.1 of real time when frames decode and up to 0.5 when they fail; not measured on a phone.
   - OFDM 5–7 may well fail here without anything being broken: on our recordings without radios (1 m apart)
     OFDM 3 passed 85% of the frames, OFDM 4 58%, OFDM 5 none. That says nothing about a link through radios.
2. **Real radios.** Dev server running, phone A (sender) on `/tests/radio.html?phone=a`, phone B (receiver) on
   `?phone=b`, green button tapped on each.
   - `systemd-inhibit tools/radio.py session tests/radio/session.json` in the background (5 steps; `--from N`
     resumes): all fast speeds, full messages, slow speeds, other direction, weak link.
   - Free experiments: `tools/radio.py freemode` opens the normal app with a recorder on both phones;
     `tools/radio.py free` reports on them.
   - Compare the SNR each speed needed with `NEEDS` in `src/modem/linkquality.js`, discuss, then change.

### Lessons from the first field test
- Leaving the page or a phone call stops iPhone audio. The page now restarts it, but this was never seen
  working on an iPhone. Do not write to Claude from a phone that is running a test.
- Keep a series under 15 minutes, most important steps first, one simple grip for all steps: the placement
  instructions on the screen were not followed. Do not move the phones between presses. Laptop on mains power.
- `captures/NOTES-1225.md` says which runs are not valid comparisons. Read it before using the recordings.

## Open questions and ideas for more speed
- **Warm-up:** 400 ms is a quarter of a 1.7 s message. The few valid presses lost only 30–50 ms. Measure again
  with the `sound` test (press PTT only when the screen turns red), then shorten it.
- **Speed advice is careful:** on random radio links it averages 3126 bit/s, the best speed for each link 4378.
  Idea: after a clean message, suggest one speed higher.
- **Loudness:** above a low level the radio gets hardly any louder, only more distorted. Try `--gain` below 1.
- **Very weak links** are no better than with the old modem: both deliver 76.7% of the messages.
- On 3% of the random radio links the new app was not faster. Not looked into.
- Safari does not report whether its auto gain and noise suppression are off (agc/ns = None); check it with
  the rising-volume part of the `sound` test.
- Not measured: longer distance, squelch on and off, other radios and phones, real use of the app.

## Commands
- `./serve.sh`: dev server on port 8642
- `tests/run.sh`: unit tests (server must be running)
- `tests/run.sh 'tests/links.html?links=20'`: every speed on random links; run it after any modem change
- `python3 tools/build.py && python3 tests/offline_check.py`: installable app
- `tools/radio.py --help`: radio tests

On this laptop only (not in git), `captures/lab/` repeats the comparisons in the README; its saved results are in `out/`:
- `gjs -m captures/lab/field.js new '[5,6,7,8]' radio` (`step` numbers, 1–10): the signal rebuilt through the field recordings (`room` =
  the ones without radios; `old '["normal","fast","turbo"]'` = the old modem). FSK 1, FSK 3 and OFDM 1–7 on `radio` now
  give 90, 93, 92, 91, 84, 36, 26, 14, 0%.
- `captures/lab/deliver-run.sh` (whole deliveries, old against new) and `exam-run.sh` (all speeds on random links).
- Random links already used: 1–420 and 1001–1120 for design, 20001–20300, 30001–30030, 40001–40300 and
  50001–50005 for tests. Start a new exam from 60001.
