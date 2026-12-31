"""Run the local seven-track studio. Python 3.11+, standard library only."""
from __future__ import annotations

import argparse
import json
import os
import secrets
import threading
import time
import webbrowser
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from activity import Activity

WEB = Path(__file__).resolve().parent / "web"
ASSETS = {
    "": ("index.html", "text/html"),
    "studio.css": ("studio.css", "text/css"),
    "app.js": ("app.js", "text/javascript"),
    "engine.js": ("engine.js", "text/javascript"),
    "score.js": ("score.js", "text/javascript"),
    "mixer.js": ("mixer.js", "text/javascript"),
    "example.json": ("example.json", "application/json"),
}
MAX_EVENTS = 512
IDLE = 45
INTERVAL = 0.75


class Listener:
    """A bounded, opt-in, per-tab queue. Never persist a session or its path."""

    def __init__(self, home: Path):
        self.reader = Activity(home)
        self.lock = threading.Lock()
        self.end = threading.Event()
        self.events = deque(maxlen=MAX_EVENTS)
        self.active = 0
        self.warning = ""
        self.overflow = False
        self.seen = time.monotonic()
        self.thread = threading.Thread(target=self._read, daemon=True)
        self.thread.start()

    def _read(self):
        try:
            while not self.end.is_set():
                with self.lock:
                    if time.monotonic() - self.seen >= IDLE:
                        self.end.set()
                        break
                try:
                    result = self.reader.poll()
                    with self.lock:
                        if self.end.is_set():
                            break
                        self.active = result["active"]
                        self.warning = result["warning"]
                        self.overflow |= len(self.events) + len(result["events"]) > MAX_EVENTS
                        self.events.extend(result["events"])
                except Exception:
                    with self.lock:
                        self.active = 0
                        self.warning = "Не удалось прочитать события. Проверь локальный источник."
                self.end.wait(INTERVAL)
        finally:
            self.end.set()
            self.reader.close()
            with self.lock:
                self.events.clear()

    def take(self):
        with self.lock:
            if self.end.is_set():
                return None
            self.seen = time.monotonic()
            batch = list(self.events)
            self.events.clear()
            warning = "Пропущены ранние события переполненной очереди." if self.overflow else self.warning
            self.overflow = False
            return {"events": batch, "active": self.active, "warning": warning}

    def close(self):
        self.end.set()
        self.thread.join(timeout=2)


class Studio(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = False

    def __init__(self, home: Path):
        super().__init__(("127.0.0.1", 0), Handler)
        self.home = home
        self.host = "127.0.0.1:" + str(self.server_port)
        self.origin = "http://" + self.host
        self.prefix = "/" + secrets.token_urlsafe(24) + "/"
        self.url = self.origin + self.prefix
        self.lock = threading.Lock()
        self.sessions: dict[str, Listener] = {}
        self.closing = False

    def control(self, action, token):
        with self.lock:
            if self.closing:
                return 410, {}
            self.sessions = {k: v for k, v in self.sessions.items() if not v.end.is_set()}
            if action == "start" and token is None:
                if len(self.sessions) >= 3:
                    return 409, {"error": "Слишком много подключений. Останови лишние вкладки."}
                key = secrets.token_urlsafe(24)
                self.sessions[key] = Listener(self.home)
                return 200, {"session": key}
            reader = self.sessions.get(token)
            if action == "stop":
                if reader is not None:
                    self.sessions.pop(token)
            elif action == "events":
                packet = reader.take() if reader else None
                if packet is not None:
                    return 200, packet
                return 410, {"error": "Подключение истекло. Запусти поток заново."}
            else:
                return 400, {}
        if reader:
            reader.close()
        return 200, {"stopped": True}

    def server_close(self):
        with self.lock:
            self.closing = True
            items = list(self.sessions.values())
            self.sessions.clear()
        for item in items:
            item.close()
        super().server_close()

    def handle_error(self, request, client_address):
        # No user input, error details or URL tokens in terminal logs.
        pass


class Handler(BaseHTTPRequestHandler):
    server_version = "Studio"
    sys_version = ""

    def log_message(self, *args):
        pass

    def setup(self):
        super().setup()
        self.connection.settimeout(5)

    def _reply(self, status, body=b"", mime="application/json"):
        self.send_response(status)
        self.send_header("Content-Type", mime + "; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
        self.send_header("Content-Security-Policy",
                         "default-src 'none'; script-src 'self'; worker-src 'self'; "
                         "style-src 'self'; connect-src 'self'; media-src blob:; "
                         "img-src 'self' data:; frame-ancestors 'none'; "
                         "base-uri 'none'; form-action 'none'")
        self.end_headers()
        self.wfile.write(body)

    def _route(self):
        if self.headers.get_all("Host") != [self.server.host]:
            return None
        if not self.path.startswith(self.server.prefix):
            return None
        return self.path[len(self.server.prefix):]

    def do_GET(self):
        entry = ASSETS.get(self._route())
        if not entry:
            return self._reply(404)
        file, mime = entry
        try:
            data = (WEB / file).read_bytes()
        except OSError:
            return self._reply(404)
        self._reply(200, data, mime)

    def do_POST(self):
        if (self._route() != "source" or self.headers.get_all("Origin") != [self.server.origin]
                or self.headers.get("X-Local") != "1"
                or self.headers.get_content_type() != "application/json"):
            return self._reply(403)
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 160:
                return self._reply(400)
            obj = json.loads(self.rfile.read(size))
            if type(obj) is not dict or type(obj.get("action")) is not str:
                return self._reply(400)
            expected = {"action"} if obj["action"] == "start" else {"action", "session"}
            if set(obj) != expected or type(obj.get("session", "")) is not str:
                return self._reply(400)
        except (ValueError, UnicodeError, OSError):
            return self._reply(400)
        try:
            status, reply = self.server.control(obj["action"], obj.get("session"))
        except Exception:
            return self._reply(500, b'{"error":"Local source unavailable"}')
        self._reply(status, json.dumps(reply, separators=(",", ":")).encode("utf-8"))


def main():
    parser = argparse.ArgumentParser(description="Local agent sonification")
    parser.add_argument("--no-browser", action="store_true", help="print the local address only")
    parser.add_argument("--codex-home", type=Path, help="override the local Codex directory")
    args = parser.parse_args()
    home = args.codex_home or Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex")
    with Studio(home.expanduser()) as server:
        print("Local studio (keep this URL private):", server.url, flush=True)
        print("Press Ctrl+C to stop. Agent input is off until selected and started.", flush=True)
        if not args.no_browser:
            webbrowser.open(server.url)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
