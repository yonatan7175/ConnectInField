#!/usr/bin/env python3
"""Radio test loop: one phone plays, the מ.ק pair carries it, the other phone records,
and the result is printed here. Needs ./serve.sh running and tests/radio.html open on both
phones (?phone=a and ?phone=b).

  tools/radio.py phones                              are both phones ready?
  tools/radio.py run sound  --label "no radio"       measure the channel (3 presses)
  tools/radio.py run speeds --label "5 m" --reps 3   frames at every speed (or --speeds O2,O4,F1)
  tools/radio.py run message                         a full message at every speed
  tools/radio.py run leak                            no PTT: nothing may arrive
  tools/radio.py run speeds --sim '{"rangeKm":8}'    same test through the simulator, no phones
  tools/radio.py run probe                           how many bit/s this link could carry
  tools/radio.py session tests/radio/session.json [--from 4]   a guided series
  tools/radio.py freemode | free                     open the recorded normal app | report on it
  tools/radio.py show RUN | compare RUN RUN | list
Options: --dir ab|ba, --gain 0.5 (digital volume), --auto (start without a tap).
Every run is kept in captures/ (never committed): RUN.json (settings + result), RUN.f32 (audio).
"""
import argparse
import json
import os
import subprocess
import sys
import time
import urllib.parse
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CAP = os.path.join(ROOT, "captures")
PORT = os.environ.get("PORT", "8642")
BASE = f"http://127.0.0.1:{PORT}"


def get(path):
    return json.load(urllib.request.urlopen(BASE + path, timeout=10))


def cmd(phone, **c):
    req = urllib.request.Request(f"{BASE}/api/cmd?role={phone}", data=json.dumps(c).encode(), method="POST")
    urllib.request.urlopen(req, timeout=10).read()


def page(path, tag):
    out = subprocess.run([os.path.join(ROOT, "tests/run.sh"), path], capture_output=True, text=True, timeout=600).stdout
    for line in out.splitlines():
        at = line.find(tag + " ")  # the page title can precede it on the same line
        if at >= 0:
            return json.loads(line[at + len(tag) + 1:])
    sys.exit(f"{path.split('?')[0]} failed:\n{out[:2000]}")


def path_of(run):
    return os.path.join(CAP, run + ".json")


def load(run):
    with open(path_of(run)) as f:
        return json.load(f)


def save(r):
    with open(path_of(r["run"]), "w") as f:
        json.dump(r, f, ensure_ascii=False)


def problems(phone):
    c = get("/api/clients").get(phone)
    if not c or c["ago"] > 5:
        return f"phone {phone.upper()}: page is not open (or the screen is off)"
    if not c.get("enabled"):
        return f"phone {phone.upper()}: tap the green button on the page"
    if c.get("state") != "idle":
        return f"phone {phone.upper()}: busy ({c.get('state')}); reload its page"
    return None


class Skipped(Exception):
    pass


def wait(phone, event, since, timeout):
    end = time.time() + timeout
    while time.time() < end:
        for r in get(f"/api/reports?since={since}"):
            if r.get("role") in ("a", "b") and r["event"] == "error":
                sys.exit(f"phone {r['role'].upper()} error: {r.get('error')}")
            if r.get("role") == phone and r["event"] == "skipped":
                raise Skipped
            if r.get("role") == phone and r["event"] == event:
                return r
        time.sleep(0.5)
    sys.exit(f"phone {phone.upper()}: no '{event}' within {timeout} s")


def run(a):
    tx_phone, rx_phone = a.dir
    if not a.sim:
        bad = [p for p in map(problems, "ab") if p]
        if bad:
            sys.exit("\n".join(bad))
    name = f"radio-{time.strftime('%m%d-%H%M%S')}-{a.suite}"
    opts = {"suite": a.suite, "seed": a.seed if a.seed is not None else int(time.time()) % 256}
    for k in ("frames", "reps", "rows", "probe", "noise"):
        if getattr(a, k, None) is not None:
            opts[k] = getattr(a, k)
    if a.speeds:
        opts["speeds"] = a.speeds
    os.makedirs(CAP, exist_ok=True)
    q = urllib.parse.urlencode({"name": name + "-tx", "opts": json.dumps(opts)}, quote_via=urllib.parse.quote)
    meta = page("tests/radio-gen.html?" + q, "META")
    r = {"run": name, "suite": a.suite, "label": a.label, "dir": a.dir, "gain": a.gain, "opts": opts,
         "at": time.strftime("%Y-%m-%d %H:%M"), "tx": name + "-tx", "rx": name, "meta": meta}
    query = {"run": name}
    if a.sim:
        r["sim"] = query["sim"] = a.sim
    else:
        reps = get("/api/reports")
        since = reps[-1]["n"] if reps else 0
        try:
            cmd(rx_phone, cmd="rec", title=a.title, text=a.rx_text)
            wait(rx_phone, "recording", since, 1800)
            presses = [{k: p[k] for k in ("start", "len", "sec", "pttAt", "noPtt")} for p in meta]
            cmd(tx_phone, cmd="play", name=name + "-tx", presses=presses, gain=a.gain, auto=a.auto, title=a.title, text=a.tx_text)
            wait(tx_phone, "armed", since, 60)
            print(f"{name}: {len(meta)} presses, {sum(p['sec'] for p in meta):.0f} s of sound. Waiting for phone {tx_phone.upper()}...", flush=True)
            r["starts"] = wait(tx_phone, "played", since, 1800)["starts"]
        except (SystemExit, KeyboardInterrupt, Skipped):
            cmd(tx_phone, cmd="cancel")
            cmd(rx_phone, cmd="cancel")
            cmd(rx_phone, cmd="stop", name="radio-aborted")  # leave the receiver ready for the next run
            raise
        time.sleep(1)
        cmd(rx_phone, cmd="stop", name=name)
        r["phone"] = wait(rx_phone, "uploaded", since, 300)
    save(r)
    r["result"] = page("tests/radio-analyze.html?" + urllib.parse.urlencode(query, quote_via=urllib.parse.quote), "RESULT")
    save(r)
    show(r)
    if not a.sim:
        ok, text = summary(r)
        for ph in "ab":
            cmd(ph, cmd="result", ok=ok, title="הניסוי נקלט" if ok else "כמעט לא נקלט", text=text)
    return r


def best_level(r):
    return max(next(p["probe"] for p in r["result"]["presses"] if "probe" in p), key=lambda v: v["bitrate"])


def summary(r):
    """A few words in Hebrew for the phones' screens."""
    x = r["result"]
    if x["heard"] < x["markers"] / 2:
        return False, f"נשמעו {x['heard']} מתוך {x['markers']} סימנים."
    fr = [p["frames"] for p in x["presses"] if "frames" in p]
    if fr:
        return True, "\n".join(f"{i}: {sum(f['ok'] for f in g)}/{sum(f['sent'] for f in g)}" for i, g in group(fr).items())
    if r["suite"] == "probe":
        return True, f"הקשר מסוגל בערך ל-{best_level(r)['bitrate']} bit/s"
    return True, "הניסוי הבא יופיע מיד."


def session(a):
    with open(a.file) as f:
        steps = json.load(f)
    place, done = [], []
    for i, s in enumerate(steps, 1):
        if i < a.start:
            continue
        best = max(place, default=None, key=lambda r: best_level(r)["bitrate"])
        fill = lambda t: t and t.replace("{best}", best["label"].replace("volume", "ווליום").replace("cm", 'ס"מ') if best else "ווליום 100%, 3 ס\"מ")
        opts = argparse.Namespace(**{"dir": "ab", "gain": 1, "frames": None, "reps": None, "rows": None, "seed": None, "speeds": None, "auto": False,
                                     "sim": a.sim, "label": "", **{k: v for k, v in s.items() if k not in ("tx", "rx", "group")}},
                                  title=f"ניסוי {i} מתוך {len(steps)}", tx_text=fill(s.get("tx")), rx_text=fill(s.get("rx")))
        for attempt in range(12):
            told = None
            while not a.sim and (bad := [p for p in map(problems, "ab") if p]):
                if bad != told:
                    print("waiting: " + "; ".join(bad), flush=True)
                    told = bad
                time.sleep(2)
            print(f"\n##### step {i}/{len(steps)}: {s['suite']} {s.get('label', '')}", flush=True)
            try:
                r = run(opts)
            except Skipped:
                print("skipped on the phone", flush=True)
                break
            except (SystemExit, OSError, subprocess.TimeoutExpired) as e:
                print(f"step failed: {e}", flush=True)
                time.sleep(3)
                continue
            if not a.sim and r["result"]["heard"] == 0:
                print("nothing was heard, repeating the step", flush=True)
                time.sleep(6)
                continue
            done.append(r["run"])
            if s.get("group") == "place":
                place.append(r)
            if not a.sim:
                time.sleep(4)  # let the result be read
            break
    print("\nSESSION DONE. Runs: " + " ".join(done), flush=True)
    if not a.sim:
        for ph in "ab":
            cmd(ph, cmd="result", ok=True, title="רגע, ממשיכים" if a.more else "הסדרה הסתיימה", text="לא לסגור את הדף ולא להזיז את הטלפון. החלק הבא מיד מופיע." if a.more else "כל הכבוד! ההקלטות נשמרו.")


def freemode():
    for ph in "ab":
        cmd(ph, cmd="goto", url=f"/tests/radio-app.html?phone={ph}")
    print("both phones: opening the recorded normal app")


def free(hours):
    """Report on free experiments made with tests/radio-app.html."""
    ev = []
    with open(os.path.join(CAP, "reports.jsonl")) as f:
        for line in f:
            r = json.loads(line)
            if str(r.get("event", "")).startswith("free-") and r["t"] > time.time() - hours * 3600:
                ev.append(r)
    of = lambda e: [r for r in ev if r["event"] == e]
    with open(os.path.join(CAP, "free-index.json"), "w") as f:
        json.dump({"tx": of("free-tx"), "rx": of("free-rx")}, f)
    rows = page("tests/radio-free.html", "RESULT")
    with open(os.path.join(CAP, time.strftime("free-report-%m%d-%H%M%S.json")), "w") as f:
        json.dump({"rows": rows, "events": [r for r in ev if r["event"] != "free-rx"]}, f, ensure_ascii=False)
    num = lambda v: "-" if v is None else f"{v:.1f}"
    lines = [(n["at"], f"{'':8} note {n['role'].upper()}: {n['text']}") for n in of("free-note")]
    for r in rows:
        if r.get("error"):
            lines.append((r["t0"], f"{'':8} {r['role'].upper()}: {r['error']}"))
            continue
        app = [m for m in of("free-msg") if m["msgId"] == r["msgId"] and m["role"] != r["role"]]
        lines.append((r["t0"], f"{r['role'].upper()}  {r['msgId']:04X}  {speed_name(r['step']):<6} {r['sec']:5.1f} s  frames {r.get('ok', '-')}/{r['sent']} (needs {r['need']})  SNR {num(r.get('snr'))}  peak {num(r.get('peak'))}  app: "
                      + (("delivered" if app[0]["ok"] else "damaged") if app else "not delivered") + ("" if r["recorded"] else "  (NOT RECORDED: the other phone was not listening)")))
    for t, line in sorted(lines):
        print(time.strftime("%H:%M:%S", time.localtime(t / 1000)), line)
    print(f"{len(rows)} transmissions, {sum(c['len'] for c in of('free-rx')) / 8000:.0f} s recorded")


def show(r):
    x = r["result"]
    print(f"\n=== {r['run']}  \"{r['label']}\"  {r['dir'][0].upper()}->{r['dir'][1].upper()}  gain {r['gain']}{'  SIMULATED ' + r['sim'] if r.get('sim') else ''}")
    ph = r.get("phone")
    if ph:
        print(f"recording {ph['sec']:.0f} s, peak {ph['peak']:.2f}, lost audio chunks {ph['gaps']}, mic processing agc={ph['agc']} ns={ph['ns']} ec={ph['ec']}")
        if ph["peak"] > 0.98:
            print("!! the recording clips: move the phone away from the speaker or lower the radio's volume")
    print(f"markers heard {x['heard']}/{x['markers']}, clock difference {x['ppm']} ppm, clipped samples {x['clipped']}")
    if r["suite"] == "leak":
        ok = sum(p["frames"]["ok"] for p in x["presses"])
        print("LEAK: the phones hear each other directly, move them apart" if x["heard"] or ok else "no leak: the phones do not hear each other")
        return
    if x["heard"] < x["markers"] / 2:
        print("!! most markers were not heard: the numbers below are not reliable")
    for p in x["presses"]:
        if "tones" in p:
            t = p["tones"]
            print(f"\n-- {p['name']} (marker match {p['rho']})\nnoise with PTT held {t['noiseDb']} dBFS; hum " + ", ".join(f"{h['f']} Hz {h['db']}" for h in t["hum"]))
            print("   Hz   level  SNR3k  harmonics  signal/(noise+dist)   [dB]")
            for v in t["response"]:
                bar = "#" * max(0, round((v["rel"] + 40) / 2))
                print(f"{v['f']:5d} {v['rel']:7} {v['snr']:6} {v['thd']:10} {v['purity']:12}   {bar}")
            print("input level -> output, rising / falling (3rd harmonic):")
            print("  " + "\n  ".join(f"{v['in']:4d} -> {v['up']:6} / {v['down']:6}  ({v['h3']})" for v in t["levels"]))
            print("two tones, distortion products: " + ", ".join(f"{v['in']} dB: {v['imd3']} dB" for v in t["twotone"]))
            print("echo after direct sound: " + ", ".join(f"{v['ms']} ms {v['db']}" for v in t["echo"]))
        if "probe" in p:
            print("\n-- capacity probe: possible bit/s at 6 dB from the theoretical limit")
            print("drive rms   200-3700   600-2000   400-2800 (OFDM)")
            for v in p["probe"]:
                print(f"{v['rms']:9} {v['bitrate']:10} {v['bitrateTurboBand']:10} {v['bitrateWide']:10}")
            b = best_level(r)
            print(f"at the best level ({b['rms']}; OFDM 1-3 use 0.4, 4-7 use 0.28):\n   Hz   level   SNR   signal/(noise+distortion)  [dB]")
            for v in b["bands"]:
                print(f"{v['f']:5d} {v['db']:7} {v['snr']:6} {v['sinad']:6}   " + "#" * max(0, round((v["sinad"] or 0) / 1.5)))
        if "steady" in p:
            s = p["steady"]
            print(f"\n-- steady tone (marker match {p['rho']}): level {s['db']} dBFS, swings {s['p5']}..+{s['p95']} dB, end vs start {s['startVsEnd']} dB, dropouts {s['dropouts']}/{s['blocks']}, clock {s['clockPpm']} ppm")
        if "keyup" in p:
            k = p["keyup"]
            print(f"\n-- PTT start (cue at 1.5 s): channel opened at {k['opened']} s, sound first heard at {k['firstHeard']} s, gap {k['gapMs']} ms")
    fr = [p["frames"] for p in x["presses"] if "frames" in p]
    if fr:
        print("\nspeed      frames ok   values wrong   SNR / lowest   bit/s" + ("  messages" if "need" in fr[0] else ""))
        for i, g in group(fr).items():
            ser = [f["ser"] for f in g if f["ser"] is not None]
            snr = [v for f in g if (v := f.get("snr", f.get("warmSnr"))) is not None]  # warmSnr: runs from before the new modem
            lo = [v for f in g if (v := f.get("snrMin")) is not None]
            f1 = lambda v, fn: f"{fn(v):.1f}" if v else "-"
            mean = lambda v: sum(v) / len(v)
            print(f"{i:10} {sum(f['ok'] for f in g):3}/{sum(f['sent'] for f in g):<3}     {f1(ser, mean):>6}%       {f1(snr, mean):>6} / {f1(lo, min):<6}   {g[0]['bitsPerSec']}"
                  + (f"   {sum(f['delivered'] for f in g)}/{len(g)}" if "need" in g[0] else ""))


def speed_name(step):
    """Place among all the speeds (1-10) -> the name people see (profiles.js)."""
    return f"FSK {step}" if step <= 3 else f"OFDM {step - 3}"


def group(frames):
    out = {}
    for f in frames:
        out.setdefault(f["id"], []).append(f)
    return out


def compare(a, b):
    """b minus a: with a = phone to phone and b = through the radio, this is the radio alone."""
    print(f"A = {a['run']} \"{a['label']}\"\nB = {b['run']} \"{b['label']}\"")
    first = lambda r, k: next((p[k] for p in r["result"]["presses"] if k in p), None)
    ta, tb = first(a, "tones"), first(b, "tones")
    if ta and tb:
        print(f"noise {ta['noiseDb']} -> {tb['noiseDb']} dBFS, loudest tone {ta['refDb']} -> {tb['refDb']} dBFS\n   Hz  A level  B level  B-A    SNR A   SNR B")
        for u, v in zip(ta["response"], tb["response"]):
            print(f"{u['f']:5d} {u['rel']:7} {v['rel']:8} {v['rel'] - u['rel']:6.1f} {u['snr']:7} {v['snr']:7}")
        for k, n in (("twotone", "two-tone distortion"), ("echo", "echo")):
            key, val = ("in", "imd3") if k == "twotone" else ("ms", "db")
            print(n + ": " + ", ".join(f"{u[key]}: {u[val]} -> {v[val]}" for u, v in zip(ta[k], tb[k])))
    ga, gb = (group([p["frames"] for p in r["result"]["presses"] if "frames" in p]) for r in (a, b))
    for i in [*ga, *[k for k in gb if k not in ga]]:
        s = lambda g: f"{sum(f['ok'] for f in g)}/{sum(f['sent'] for f in g)}" if g else "-"
        print(f"{i:10} frames {s(ga.get(i))} -> {s(gb.get(i))}")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="do", required=True)
    sub.add_parser("phones")
    sub.add_parser("list")
    sub.add_parser("show").add_argument("run")
    c = sub.add_parser("compare")
    c.add_argument("a")
    c.add_argument("b")
    p = sub.add_parser("run")
    p.add_argument("suite", choices=["sound", "speeds", "message", "leak", "probe", "ptt", "noise"])
    p.add_argument("--label", default="")
    p.add_argument("--dir", default="ab", choices=["ab", "ba"])
    p.add_argument("--gain", type=float, default=1)
    p.add_argument("--frames", type=int)
    p.add_argument("--reps", type=int)
    p.add_argument("--rows", type=int)
    p.add_argument("--seed", type=int)
    p.add_argument("--speeds", type=lambda v: v.upper().split(","), help="comma list: F1-F3 = FSK, O1-O7 = OFDM, e.g. O2,O4 (default: all)")
    p.add_argument("--auto", action="store_true")
    p.add_argument("--sim", help="simulator settings as JSON instead of phones")
    p.set_defaults(title=None, tx_text=None, rx_text=None)
    s = sub.add_parser("session")
    s.add_argument("file")
    s.add_argument("--from", dest="start", type=int, default=1)
    s.add_argument("--sim")
    s.add_argument("--more", action="store_true", help="another part follows: tell the phones to stay")
    sub.add_parser("freemode")
    sub.add_parser("free").add_argument("--hours", type=float, default=6)
    a = ap.parse_args()
    if a.do == "phones":
        for ph in "ab":
            print(problems(ph) or f"phone {ph.upper()}: ready")
    elif a.do == "list":
        for f in sorted(os.listdir(CAP)):
            if f.startswith("radio-") and f.endswith(".json"):
                r = load(f[:-5])
                print(f"{r['run']:36} {r['dir']} {'sim' if r.get('sim') else 'real'} {'' if r.get('result') else '(not analyzed) '}{r['label']}")
    elif a.do == "show":
        show(load(a.run))
    elif a.do == "session":
        session(a)
    elif a.do == "freemode":
        freemode()
    elif a.do == "free":
        free(a.hours)
    elif a.do == "compare":
        compare(load(a.a), load(a.b))
    else:
        run(a)


if __name__ == "__main__":
    main()
