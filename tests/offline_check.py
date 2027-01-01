#!/usr/bin/env python3
"""Checks that the built app (dist/) installs and then works with no network, in headless Chrome.

    python3 tools/build.py && python3 tests/offline_check.py

1. Serves dist/ on its own port and opens it; waits until the service worker has stored the app.
2. Stops the server (the "phone" is now offline) and reloads. The app must open from the phone's
   copy, run a simulated send, load the audio worklet, and decode a real transmission in the
   receiver worker, with every module coming from the stored copy.
3. Serves a changed version: the app must offer the update, and switch to it when asked.
Exits non-zero on any failure. Needs google-chrome (or CHROME=…); no Python packages.
"""
import base64, functools, http.server, json, os, shutil, socket, struct, subprocess, sys, tempfile, threading, time, urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DIST = os.path.join(ROOT, "dist")
CHROME = os.environ.get("CHROME", "google-chrome")


# ---- a minimal Chrome DevTools Protocol client (WebSocket over a plain socket) ----
class CDP:
    def __init__(self, ws_url):
        host, path = ws_url[len("ws://"):].split("/", 1)
        h, p = host.split(":")
        self.sock = socket.create_connection((h, int(p)), timeout=120)
        key = base64.b64encode(os.urandom(16)).decode()
        self.sock.sendall((f"GET /{path} HTTP/1.1\r\nHost: {host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                           f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n").encode())
        resp = b""
        while b"\r\n\r\n" not in resp:
            resp += self.sock.recv(4096)
        assert b" 101 " in resp.split(b"\r\n")[0], resp[:200]
        self.buf = resp.split(b"\r\n\r\n", 1)[1]
        self.next_id = 0

    def _read(self, n):
        while len(self.buf) < n:
            chunk = self.sock.recv(1 << 16)
            if not chunk:
                raise ConnectionError("devtools socket closed")
            self.buf += chunk
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def _recv(self):
        data = b""
        while True:
            b0, b1 = self._read(2)
            n = b1 & 0x7F
            if n == 126:
                n = struct.unpack(">H", self._read(2))[0]
            elif n == 127:
                n = struct.unpack(">Q", self._read(8))[0]
            data += self._read(n)
            if b0 & 0x80:
                return json.loads(data)

    def call(self, method, **params):
        self.next_id += 1
        msg = json.dumps({"id": self.next_id, "method": method, "params": params}).encode()
        n = len(msg)
        head = bytes([0x81]) + (bytes([0x80 | n]) if n < 126 else bytes([0x80 | 126]) + struct.pack(">H", n)
                                if n < 65536 else bytes([0x80 | 127]) + struct.pack(">Q", n))
        mask = os.urandom(4)
        self.sock.sendall(head + mask + bytes(c ^ mask[i % 4] for i, c in enumerate(msg)))
        while True:
            r = self._recv()
            if r.get("id") == self.next_id:
                if "error" in r:
                    raise RuntimeError(f"{method}: {r['error']}")
                return r["result"]

    def js(self, expr):
        r = self.call("Runtime.evaluate", expression=expr, awaitPromise=True, returnByValue=True)
        if "exceptionDetails" in r:
            raise RuntimeError(r["exceptionDetails"].get("exception", {}).get("description") or r["exceptionDetails"])
        return r["result"].get("value")

    def wait_js(self, expr, timeout=30):
        end = time.time() + timeout
        while time.time() < end:
            try:
                v = self.js(expr)
                if v:
                    return v
            except Exception:
                pass  # page still loading
            time.sleep(0.3)
        return None


def serve(directory, port):
    class Quiet(http.server.SimpleHTTPRequestHandler):
        def log_message(self, *a):
            pass
    handler = functools.partial(Quiet, directory=directory)
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", port), handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


def stop(srv):
    srv.shutdown()
    srv.server_close()


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


# What the app must do with no network (runs in the page).
OFFLINE_JS = r"""(async () => {
  const out = {};
  const base = location.href.split('#')[0].replace(/[^/]*$/, '');
  out.controlled = !!navigator.serviceWorker.controller;
  out.version = document.querySelector('meta[name="sheteh-version"]')?.content;
  out.field = document.body.classList.contains('field') && !document.querySelector('[data-page=tx]').hidden;
  out.buttons = document.querySelectorAll('#fModes .fmode').length;
  // Mode and speed are kept per radio channel, and each mode keeps its own speed.
  const el = (id) => document.getElementById(id);
  const pick = (id, value, event) => { el(id).value = value; el(id).dispatchEvent(new Event(event)); };
  const tap = (kind) => document.querySelector(`#fModes [data-kind=${kind}]`).click();
  const shown = () => `${document.querySelector('.fmode.active').dataset.kind} ${el('fSpeed').value}/${el('fSpeed').max}`;
  const on = (channel) => { pick('fChannel', channel, 'change'); return shown(); };
  on(3); pick('fSpeed', 5, 'input'); tap('fsk'); pick('fSpeed', 2, 'input');
  const seen = [shown(), on(4), on(3)];
  tap('ofdm');
  out.channels = [...seen, shown()].join(', ');
  try {
    const ctx = new AudioContext();
    await ctx.audioWorklet.addModule(base + 'src/ui/capture-worklet.js');
    out.worklet = 'ok';
  } catch (e) { out.worklet = 'FAIL ' + e.message; }
  try {
    const { DEFAULT, speed } = await import(base + 'src/modem/profiles.js');
    const { encodeMessage, toFrames } = await import(base + 'src/modem/message.js');
    const { modulate } = await import(base + 'src/modem/modulator.js');
    const text = 'בדיקה בלי אינטרנט 12345';
    const enc = await encodeMessage({ type: 'text', text });
    const noise = (sec) => new Float32Array(Math.round(sec * 8000)).map(() => (Math.random() - 0.5) * 0.002);
    const speeds = [DEFAULT, speed(3)]; // one of each kind: OFDM and FSK
    const parts = speeds.flatMap((p, i) => [noise(1), modulate(p, toFrames(enc.bytes, 0x0ff1 + i, p, 0), { warmupMs: 300 }).samples, noise(p.frameSec + 4)]);
    const w = new Worker(base + 'src/modem/rx-worker.js', { type: 'module' });
    const got = new Promise((res) => {
      const texts = [];
      w.onmessage = (e) => { if (e.data.type === 'message' && texts.push(e.data.m.content?.text) === speeds.length) res({ texts }); };
      w.onerror = (e) => res({ error: 'worker error: ' + (e.message || 'failed to load') });
      setTimeout(() => res({ error: 'timeout' }), 90000);
    });
    for (const x of parts) for (let i = 0; i < x.length; i += 4096) w.postMessage({ type: 'push', d: x.slice(i, i + 4096), rate: 8000 });
    const m = await got;
    out.worker = m.error ? 'FAIL ' + m.error : (m.texts.every((t) => t === text) ? 'decoded' : 'FAIL wrong text: ' + JSON.stringify(m.texts).slice(0, 80));
  } catch (e) { out.worker = 'FAIL ' + e.message; }
  return out;
})()"""


def main():
    if not os.path.isfile(os.path.join(DIST, "sw.js")):
        sys.exit("dist/ not built: run python3 tools/build.py first")
    fails = []

    def check(ok, name, detail=""):
        print(("PASS  " if ok else "FAIL  ") + name + (f"  — {detail}" if detail else ""))
        if not ok:
            fails.append(name)

    tmp = tempfile.mkdtemp()
    profile = os.path.join(tmp, "chrome")
    port = free_port()
    url = f"http://127.0.0.1:{port}/"  # 127.0.0.1 counts as a secure origin, like https
    srv = serve(DIST, port)
    chrome = subprocess.Popen([CHROME, "--headless=new", "--no-sandbox", "--disable-gpu", "--no-first-run",
                               f"--user-data-dir={profile}", "--remote-debugging-port=0",
                               "--autoplay-policy=no-user-gesture-required", "about:blank"],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        port_file = os.path.join(profile, "DevToolsActivePort")
        for _ in range(100):
            if os.path.exists(port_file) and open(port_file).read().strip():
                break
            time.sleep(0.1)
        dport = open(port_file).read().split()[0]
        pages = json.load(urllib.request.urlopen(f"http://127.0.0.1:{dport}/json/list"))
        cdp = CDP(next(p for p in pages if p["type"] == "page")["webSocketDebuggerUrl"])

        # 1. first visit, online: the service worker stores the app
        cdp.call("Page.navigate", url=url)
        ready = cdp.wait_js("navigator.serviceWorker.ready.then(() => !!navigator.serviceWorker.controller)", 40)
        cached = cdp.js("caches.keys().then(async (k) => k.length ? (await (await caches.open(k[0])).keys()).length : 0)")
        check(bool(ready), "first visit: app stored on the device", f"{cached} files cached")
        v1 = cdp.js("document.querySelector('meta[name=sheteh-version]').content")

        # 2. offline: server gone, reload
        stop(srv)
        try:
            urllib.request.urlopen(url, timeout=2)
            check(False, "server is really down")
        except Exception:
            pass
        cdp.call("Page.reload", ignoreCache=True)
        cdp.wait_js("document.readyState === 'complete' && document.querySelectorAll('#fModes .fmode').length > 0", 30)
        r = cdp.js(OFFLINE_JS)
        check(r["controlled"] and r["field"] and r["buttons"] == 2, "offline: app opens in field mode",
              f"version {r['version']}, {r['buttons']} reception buttons")
        check(r["channels"] == "fsk 2/3, ofdm 2/7, fsk 2/3, ofdm 5/7", "offline: mode and speed are remembered per radio channel", r["channels"])
        # development mode: the switch at the bottom, then the lab's first simulated send
        cdp.js("document.getElementById('devToggle').click(), true")
        send = cdp.wait_js("location.hash === '#send' && (document.getElementById('sendMetrics')?.innerText || '').includes('/')"
                           " && document.getElementById('sendMetrics').innerText.replace(/\\s+/g, ' ').trim().slice(0, 90)", 30)
        check(bool(send), "offline: development mode and simulated send run", send or "no result")
        check(r["worklet"] == "ok", "offline: microphone capture worklet loads", r["worklet"])
        check(r["worker"] == "decoded", "offline: receiver worker decodes OFDM and FSK", r["worker"])

        # 3. a new version is published: offered, and applied only when asked
        dist2 = os.path.join(tmp, "dist2")
        shutil.copytree(DIST, dist2)
        v2 = "test" + v1[4:]
        for f in ("sw.js", "index.html"):
            p = os.path.join(dist2, f)
            s = open(p, encoding="utf-8").read()
            assert v1 in s
            open(p, "w", encoding="utf-8").write(s.replace(v1, v2))
        srv = serve(dist2, port)
        cdp.call("Page.reload")
        bar = cdp.wait_js("!!document.getElementById('updateBar')", 40)
        still = cdp.js("document.querySelector('meta[name=sheteh-version]').content")
        check(bool(bar) and still == v1, "update: offered, old version keeps running", f"running {still}")
        cdp.js("document.querySelector('#updateBar button.primary').click(), true")
        now = cdp.wait_js(f"document.querySelector('meta[name=sheteh-version]')?.content === '{v2}' && '{v2}'", 30)
        check(now == v2, "update: switches after 'עדכן עכשיו'", f"now {now}")
        stop(srv)
    finally:
        chrome.kill()
        chrome.wait()
        shutil.rmtree(tmp, ignore_errors=True)

    print("ALL PASSED" if not fails else f"{len(fails)} FAILED")
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()
