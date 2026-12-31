"""Loopback integration tests. All reader inputs are synthetic and temporary."""
import http.client
import json
import sys
import threading
import time
import unittest
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import studio


class ServerTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.logs = self.home / "sessions"
        self.logs.mkdir()
        self.path = self.logs / "rollout-test.jsonl"
        # Serve an inert page instead of the application in this transport test.
        web = self.home / "assets"
        web.mkdir()
        (web / "index.html").write_bytes(b"<title>Test</title>")
        config = patch.multiple(studio, WEB=web, INTERVAL=.025)
        config.start()
        self.addCleanup(config.stop)
        self.server = studio.Studio(self.home)
        self.thread = threading.Thread(target=self.server.serve_forever,
                                       kwargs={"poll_interval": .02}, daemon=True)
        self.thread.start()
        self.addCleanup(self.stop_server)

    def stop_server(self):
        if not self.server.closing:
            self.server.shutdown()
            self.server.server_close()
            self.thread.join(3)
        self.assertFalse(self.thread.is_alive())

    def send(self, body=None, *, route="source", status=200, headers=None, absolute=False):
        target = route if absolute else self.server.prefix + route
        fields = {"Origin": self.server.origin, "X-Local": "1", "Content-Type": "application/json"}
        fields.update(headers or {})
        fields = {k: v for k, v in fields.items() if v is not None}
        data = body if body is None or isinstance(body, bytes) else json.dumps(body).encode()
        with closing(http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=4)) as conn:
            conn.request("GET" if body is None else "POST", target, data, fields)
            response = conn.getresponse()
            raw = response.read()
            self.assertEqual(response.status, status)
            self.assertEqual(response.getheader("Cache-Control"), "no-store")
            self.assertEqual(response.getheader("Referrer-Policy"), "no-referrer")
            self.assertIn("microphone=()", response.getheader("Permissions-Policy"))
            if not raw or body is None:
                return raw
            return json.loads(raw)

    def start(self):
        data = self.send({"action": "start"})
        self.assertEqual(set(data), {"session"})
        self.assertTrue(data["session"])
        return data["session"]

    def events(self, token, status=200):
        packet = self.send({"action": "events", "session": token}, status=status)
        if status == 200:
            self.assertEqual(set(packet), {"events", "active", "warning"})
            self.assertIsInstance(packet["warning"], str)
            self.assertIs(type(packet["active"]), int)
            for event in packet["events"]:
                self.assertEqual(set(event), {"ms", "kind", "agent", "value"})
                self.assertIs(type(event["ms"]), int)
                self.assertTrue(0 <= event["ms"] < 60000)
                self.assertIs(type(event["agent"]), int)
                self.assertTrue(event["agent"] > 0)
                self.assertTrue(0 < event["value"] <= 1)
        return packet

    def stop(self, token):
        self.assertEqual(self.send({"action": "stop", "session": token}), {"stopped": True})

    def append(self, label, record="event_msg"):
        stamp = datetime.now(timezone.utc).isoformat(timespec="milliseconds")
        data = dict(timestamp=stamp, type=record,
                    payload=dict(type=label, turn_id="test-turn", text="unused",
                                 name="unused", arguments="unused", output="unused"))
        with self.path.open("a", encoding="utf-8") as stream:
            stream.write(json.dumps(data) + "\n")

    def wait_for_events(self, token, count):
        # Check that the producer works even if no client is fetching from its queue.
        listener = self.server.sessions[token]
        deadline = time.monotonic() + 4
        while time.monotonic() < deadline:
            with listener.lock:
                if len(listener.events) >= count:
                    break
            time.sleep(.01)
        else:
            self.fail("Local listener failed to queue synthetic events")
        return self.events(token)

    def test_opt_in_and_fixed_endpoints(self):
        with patch.object(studio, "Activity", wraps=studio.Activity) as constructor:
            self.assertEqual(self.send(route=""), b"<title>Test</title>")
            self.send(route="/", absolute=True, status=404)
            self.send(route="source", status=404)
            self.send(route="sessions/", status=404)
            self.send(route="activity.py", status=404)
            self.send(route="index.html?file=example", status=404)
            body = {"action": "start"}
            self.send(body, route="other", status=403)
            for bad in ({"Host": "127.0.0.1:1"}, {"Origin": "http://127.0.0.1:1"},
                        {"Origin": None}, {"X-Local": None}, {"Content-Type": "text/plain"}):
                self.send(body, headers=bad, status=403)
            for extra in ({"directory": "."}, {"path": str(self.path)}, {"audio": []},
                          {"session": "ignored"}, {"data": {"source": "other"}}):
                self.send({**body, **extra}, status=400)
            for bad in (b"{", b"x" * 161, [], {"action": "events"},
                        {"action": "other", "session": "none"}, {"action": "stop", "session": []}):
                self.send(bad, status=400)
            self.events("unknown", status=410)
            constructor.assert_not_called()
            self.assertFalse(self.server.sessions)
            token = self.start()
            constructor.assert_called_once_with(self.home)
            self.stop(token)

    def test_background_delivery_stop_and_gap(self):
        self.append("task_started")
        time.sleep(.02)
        first = self.start()
        listener = self.server.sessions[first]
        self.append("function_call", "response_item")
        self.append("function_call_output", "response_item")
        packet = self.wait_for_events(first, 2)
        self.assertEqual([e["kind"] for e in packet["events"]], ["call", "result"])
        self.assertEqual([e["agent"] for e in packet["events"]], [1, 1])
        self.assertEqual(packet["active"], 1)
        self.assertEqual(packet["warning"], "")
        self.assertEqual(self.events(first)["events"], [])
        self.stop(first)
        self.assertFalse(listener.thread.is_alive())
        self.assertTrue(listener.end.is_set())
        self.assertFalse(listener.events)
        self.append("custom_tool_call", "response_item")
        time.sleep(.02)
        self.events(first, status=410)
        second = self.start()
        self.assertNotEqual(first, second)
        self.append("task_complete")
        packet = self.wait_for_events(second, 1)
        self.assertEqual([e["kind"] for e in packet["events"]], ["stop"])
        self.assertEqual(packet["active"], 0)
        self.stop(second)

    def test_idle_expiry_and_shutdown(self):
        with patch.object(studio, "IDLE", .15):
            token = self.start()
            listener = self.server.sessions[token]
            self.assertTrue(listener.end.wait(3))
            listener.thread.join(1)
            self.assertFalse(listener.thread.is_alive())
            self.events(token, status=410)
        tokens = [self.start() for _ in range(3)]
        self.send({"action": "start"}, status=409)
        readers = [self.server.sessions[t] for t in tokens]
        self.stop_server()
        self.assertFalse(self.server.sessions)
        for listener in readers:
            self.assertFalse(listener.thread.is_alive())
            self.assertTrue(listener.end.is_set())
            self.assertFalse(listener.events)
            self.assertEqual(listener.reader.poll(), {"events": [], "active": 0, "warning": ""})


if __name__ == "__main__":
    unittest.main()
