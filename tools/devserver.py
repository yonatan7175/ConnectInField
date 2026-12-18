"""Static dev server (no caching) plus a small remote-test API.

Remote tests: pages opened with ?remote=sender or ?remote=receiver poll /api/poll for
commands and post what happens to /api/report (and recordings to /api/audio).
Commands are queued with POST /api/cmd?role=... (see tools/remote.py).
Everything is kept in memory and appended to captures/ for later analysis.
"""
import http.server
import json
import os
import sys
import threading
import time
from urllib.parse import parse_qs, urlparse

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CAPTURES = os.path.join(ROOT, "captures")

lock = threading.Lock()
queues = {}  # role -> [cmd, ...]
clients = {}  # role -> {"seen": t, "info": {...}}
reports = []  # [{"n", "t", "role", "event", ...}]


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=ROOT, **kw)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def log_message(self, *args):
        pass

    def _json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(n) if n else b""

    def do_GET(self):
        u = urlparse(self.path)
        q = {k: v[0] for k, v in parse_qs(u.query).items()}
        if u.path == "/api/poll":
            role = q.get("role", "?")
            with lock:
                clients[role] = {"seen": time.time(), "info": json.loads(q.get("info", "{}"))}
                cmds = queues.pop(role, [])
            return self._json(cmds)
        if u.path == "/api/clients":
            now = time.time()
            with lock:
                return self._json({r: {"ago": round(now - c["seen"], 1), **c["info"]} for r, c in clients.items()})
        if u.path == "/api/reports":
            since = int(q.get("since", 0))
            with lock:
                return self._json([r for r in reports if r["n"] > since])
        return super().do_GET()

    def do_POST(self):
        u = urlparse(self.path)
        q = {k: v[0] for k, v in parse_qs(u.query).items()}
        if u.path == "/api/cmd":
            cmd = json.loads(self._body() or b"{}")
            with lock:
                queues.setdefault(q.get("role", "?"), []).append(cmd)
            return self._json({"queued": cmd})
        if u.path == "/api/report":
            r = json.loads(self._body() or b"{}")
            with lock:
                r["n"] = len(reports) + 1
                r["t"] = round(time.time(), 2)
                reports.append(r)
                os.makedirs(CAPTURES, exist_ok=True)
                with open(os.path.join(CAPTURES, "reports.jsonl"), "a") as f:
                    f.write(json.dumps(r, ensure_ascii=False) + "\n")
            return self._json({"n": r["n"]})
        if u.path == "/api/audio":
            name = os.path.basename(q.get("name", "capture")) + ".f32"
            os.makedirs(CAPTURES, exist_ok=True)
            data = self._body()
            with open(os.path.join(CAPTURES, name), "wb") as f:
                f.write(data)
            return self._json({"saved": name, "bytes": len(data)})
        self.send_error(404)


def lan_ips():
    """Best-effort list of this machine's LAN addresses."""
    import socket
    ips = set()
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("10.255.255.255", 1))  # no packet is sent; just picks the outgoing interface
        ips.add(s.getsockname()[0])
        s.close()
    except OSError:
        pass
    return sorted(ip for ip in ips if not ip.startswith("127."))


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 and sys.argv[1].isdigit() else 8642
    lan = "--lan" in sys.argv
    host = "0.0.0.0" if lan else "127.0.0.1"
    print(f"Receiver (this laptop, microphone works): http://localhost:{port}/#live", flush=True)
    if lan:
        for ip in lan_ips():
            print(f"Sender (other laptop on the same Wi-Fi): http://{ip}:{port}/#send", flush=True)
    http.server.ThreadingHTTPServer((host, port), Handler).serve_forever()
