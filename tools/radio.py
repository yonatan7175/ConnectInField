#!/usr/bin/env python3
"""Radio test loop: one phone plays, the מ.ק pair carries it, the other phone records,
and the result is printed here. Needs ./serve.sh running and tests/radio.html open on both
phones (?phone=a and ?phone=b).

  tools/radio.py phones                              are both phones ready?
  tools/radio.py run sound  --label "no radio"       measure the channel (3 presses)
  tools/radio.py run speeds --label "5 m" --reps 3   frames of every speed (or --defs FILE.json)
  tools/radio.py run message                         a full message at every speed
  tools/radio.py run leak                            no PTT: nothing may arrive
  tools/radio.py run speeds --sim '{"rangeKm":8}'    same test through the simulator, no phones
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


def wait(phone, event, since, timeout):
    end = time.time() + timeout
    while time.time() < end:
        for r in get(f"/api/reports?since={since}"):
            if r.get("role") in ("a", "b") and r["event"] == "error":
                sys.exit(f"phone {r['role'].upper()} error: {r.get('error')}")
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
    for k in ("frames", "reps", "rows"):
        if getattr(a, k) is not None:
            opts[k] = getattr(a, k)
    if a.defs:
        with open(a.defs) as f:
            opts["defs"] = json.load(f)
    elif a.profiles:
        opts["defs"] = [{"id": i} for i in a.profiles.split(",")]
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
            cmd(rx_phone, cmd="rec")
            wait(rx_phone, "recording", since, 60)
            presses = [{k: p[k] for k in ("start", "len", "sec", "pttAt", "noPtt")} for p in meta]
            cmd(tx_phone, cmd="play", name=name + "-tx", presses=presses, gain=a.gain, auto=a.auto)
            wait(tx_phone, "armed", since, 60)
            print(f"{name}: {len(meta)} presses, {sum(p['sec'] for p in meta):.0f} s of sound. Waiting for phone {tx_phone.upper()}...", flush=True)
            r["starts"] = wait(tx_phone, "played", since, 900)["starts"]
        except (SystemExit, KeyboardInterrupt):
            cmd(rx_phone, cmd="stop", name="radio-aborted")  # leave the receiver ready for the next run
            raise
        time.sleep(1)
        cmd(rx_phone, cmd="stop", name=name)
        r["phone"] = wait(rx_phone, "uploaded", since, 300)
    save(r)
    r["result"] = page("tests/radio-analyze.html?" + urllib.parse.urlencode(query, quote_via=urllib.parse.quote), "RESULT")
    save(r)
    show(r)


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
        if "steady" in p:
            s = p["steady"]
            print(f"\n-- steady tone (marker match {p['rho']}): level {s['db']} dBFS, swings {s['p5']}..+{s['p95']} dB, end vs start {s['startVsEnd']} dB, dropouts {s['dropouts']}/{s['blocks']}, clock {s['clockPpm']} ppm")
        if "keyup" in p:
            k = p["keyup"]
            print(f"\n-- PTT start (cue at 1.5 s): channel opened at {k['opened']} s, sound first heard at {k['firstHeard']} s, gap {k['gapMs']} ms")
    fr = [p["frames"] for p in x["presses"] if "frames" in p]
    if fr:
        print("\nspeed      frames ok   symbol err   warm-up SNR  frame SNR med/min  bit/s" + ("  messages" if "need" in fr[0] else ""))
        for i, g in group(fr).items():
            ser = [f["ser"] for f in g if f["ser"] is not None]
            snr = [f["warmSnr"] for f in g if f["warmSnr"] is not None]
            lm = [f["linkMed"] for f in g if f["linkMed"] is not None]
            lo = [f["linkMin"] for f in g if f["linkMin"] is not None]
            f1 = lambda v, fn: f"{fn(v):.1f}" if v else "-"
            mean = lambda v: sum(v) / len(v)
            print(f"{i:10} {sum(f['ok'] for f in g):3}/{sum(f['sent'] for f in g):<3}     {f1(ser, mean):>6}%      {f1(snr, mean):>6}       {f1(lm, mean):>6}/{f1(lo, min):<6}   {g[0]['bitsPerSec']}"
                  + (f"   {sum(f['delivered'] for f in g)}/{len(g)}" if "need" in g[0] else ""))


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
    p.add_argument("suite", choices=["sound", "speeds", "message", "leak"])
    p.add_argument("--label", default="")
    p.add_argument("--dir", default="ab", choices=["ab", "ba"])
    p.add_argument("--gain", type=float, default=1)
    p.add_argument("--frames", type=int)
    p.add_argument("--reps", type=int)
    p.add_argument("--rows", type=int)
    p.add_argument("--seed", type=int)
    p.add_argument("--profiles", help="comma list, e.g. normal,fast")
    p.add_argument("--defs", help="JSON file: list of profile definitions to compare")
    p.add_argument("--auto", action="store_true")
    p.add_argument("--sim", help="simulator settings as JSON instead of phones")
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
    elif a.do == "compare":
        compare(load(a.a), load(a.b))
    else:
        run(a)


if __name__ == "__main__":
    main()
