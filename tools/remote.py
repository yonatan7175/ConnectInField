#!/usr/bin/env python3
"""Drive a remote test between a sender page (?remote=sender) and a receiver page
(?remote=receiver) through the dev server.

  tools/remote.py send '{"profile":"fast","rows":8}'   # send, wait, upload the recording
  tools/remote.py cmd receiver '{"cmd":"reset"}'
  tools/remote.py clients
"""
import json
import sys
import time
import urllib.request

BASE = "http://127.0.0.1:8642"


def get(path):
    return json.load(urllib.request.urlopen(BASE + path))


def post(path, obj):
    req = urllib.request.Request(BASE + path, data=json.dumps(obj).encode(), method="POST")
    return json.load(urllib.request.urlopen(req))


def last_n():
    reps = get("/api/reports")
    return reps[-1]["n"] if reps else 0


def wait_for(event, role, since, timeout=120):
    t0 = time.time()
    while time.time() - t0 < timeout:
        for r in get(f"/api/reports?since={since}"):
            if r.get("role") == role and r.get("event") == event:
                return r
        time.sleep(0.5)
    return None


def send(opts, name=None, tail=6):
    since = last_n()
    post("/api/cmd?role=receiver", {"cmd": "reset"})
    time.sleep(1.5)
    post("/api/cmd?role=sender", {"cmd": "send", **opts})
    sent = wait_for("sent", "sender", since, 180)
    if not sent:
        print("sender did not answer")
        return
    played = wait_for("played", "sender", since, 300)
    t_send, t_end = sent["t"], (played or {}).get("t", time.time())
    time.sleep(tail)
    name = name or f"rx-{int(time.time())}"
    sec = round(t_end - t_send + tail + 3)
    post("/api/cmd?role=receiver", {"cmd": "upload", "sec": sec, "name": name})
    up = wait_for("uploaded", "receiver", since, 120)
    rx = [r for r in get(f"/api/reports?since={since}") if r["role"] == "receiver" and r["event"] in ("rx-message", "rx-status")]
    msg = next((r for r in rx if r["event"] == "rx-message"), None)
    last = rx[-1] if rx else None
    print(json.dumps({
        "sent": {k: sent.get(k) for k in ("n", "msgId", "profile", "k", "total", "bytes", "gain", "error")},
        "air": round(t_end - t_send, 1),
        "decoded_on_phone": bool(msg and msg.get("ok")),
        "phone_last": {k: (last or {}).get(k) for k in ("event", "received", "count", "missing", "plan")},
        "upload": up and {k: up.get(k) for k in ("saved", "sec", "gaps", "rate")},
    }, ensure_ascii=False))


def play(name, gen_n, rx_name, gain=None, tail=4):
    """Play captures/<name>.f32 on the sender, record on the receiver, upload."""
    since = last_n()
    cmd = {"cmd": "play", "url": f"/captures/{name}.f32"}
    if gain is not None:
        cmd["gain"] = gain
    post("/api/cmd?role=sender", cmd)
    st = wait_for("playing", "sender", since, 30)
    if not st:
        print("sender did not answer")
        return
    wait_for("played", "sender", since, st["sec"] + 30)
    time.sleep(tail)
    post("/api/cmd?role=receiver", {"cmd": "upload", "sec": round(st["sec"] + tail + 3), "name": rx_name})
    up = wait_for("uploaded", "receiver", since, 30)
    print(json.dumps({"played": name, "sec": st["sec"], "upload": up and up.get("saved"), "gaps": up and up.get("gaps"), "analyze": f"tests/analyze.html?rx=captures/{rx_name}.f32&sent={gen_n}"}))


if __name__ == "__main__":
    a = sys.argv[1:]
    if a[0] == "send":
        send(json.loads(a[1]) if len(a) > 1 else {}, a[2] if len(a) > 2 else None)
    elif a[0] == "cmd":
        print(post(f"/api/cmd?role={a[1]}", json.loads(a[2])))
    elif a[0] == "play":
        play(a[1], int(a[2]), a[3], float(a[4]) if len(a) > 4 else None)
    elif a[0] == "clients":
        print(json.dumps(get("/api/clients"), ensure_ascii=False, indent=1))
