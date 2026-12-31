"""Synthetic fixtures only. No environment or system profile discovery."""
import json
import os
import sqlite3
import stat
import sys
import unittest
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from activity import Activity


class ActivityTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.folder = self.home / "sessions" / "2024" / "04" / "05"
        self.folder.mkdir(parents=True)
        self.path = self.folder / "rollout-a.jsonl"
        self.start = 1712275200000
        self.now = self.start
        clock = patch("activity.time.time_ns", side_effect=lambda: self.now * 1000000)
        clock.start()
        self.addCleanup(clock.stop)
        self.activity = Activity(self.home)
        self.addCleanup(self.activity.close)
        self.now += 500

    def line(self, ms, record="event_msg", label=None, **fields):
        timestamp = datetime.fromtimestamp((self.start + ms) / 1000, timezone.utc)
        payload = {"type": label} if label is not None else {}
        payload.update(fields)
        row = {"timestamp": timestamp.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
               "ordinal": 42, "type": record, "payload": payload}
        return (json.dumps(row) + "\n").encode()

    def append(self, *lines, path=None):
        with (path or self.path).open("ab") as f:
            f.writelines(lines)

    def expect(self, expected, active=0):
        result = self.activity.poll()
        self.assertEqual(set(result), {"events", "warning", "active"})
        self.assertEqual(result["warning"], "")
        self.assertIs(type(result["active"]), int)
        self.assertEqual(result["active"], active)
        events = result["events"]
        for event in events:
            self.assertEqual(set(event), {"ms", "kind", "agent", "value"})
            self.assertIs(type(event["agent"]), int)
            self.assertIs(type(event["ms"]), int)
            self.assertGreaterEqual(event["ms"], 0)
            self.assertLessEqual(event["ms"], self.now - self.start)
            self.assertGreater(event["agent"], 0)
            self.assertTrue(0 < event["value"] <= 1)
        self.assertEqual([(e["ms"], e["kind"], e["agent"]) for e in events], expected)
        return events

    def test_mid_task_metadata_only_and_no_repetition(self):
        self.append(self.line(-2000, label="task_started"),
                    self.line(-1, "response_item", "function_call"),
                    self.line(2, "response_item", "message", text="function_call"),
                    self.line(3, "response_item", "reasoning", content="task_complete"))
        self.expect([])
        call = self.line(5, "response_item", "function_call", arguments="ignored", name="ignored")
        self.append(call, call, self.line(9, "response_item", "function_call_output", output="ignored"),
                    self.line(11, "inter_agent_communication_metadata", content="ignored"),
                    self.line(17, "token_usage_record", usage={"input_tokens": 999, "output_tokens": 95}),
                    self.line(18, label="token_count", info={"last_token_usage": {"output_tokens": 95}}))
        self.expect([(5, "call", 1), (9, "result", 1), (11, "message", 1), (17, "tokens", 1)], 1)
        self.expect([], 1)
        self.append(self.line(22, label="task_complete"), self.line(23, label="task_started"),
                    self.line(24, label="turn_aborted"))
        self.expect([(22, "stop", 1), (23, "start", 1), (24, "abort", 1)])

    def test_new_rollout_partial_lines_and_stale_mtime(self):
        self.expect([])
        self.append(self.line(10, label="task_started"))
        self.expect([(10, "start", 1)], 1)
        line = self.line(18, "response_item", "custom_tool_call")
        self.append(line[:40])
        self.expect([], 1)
        self.append(line[40:], self.line(20, "response_item", "custom_tool_call_output"))
        os.utime(self.path, (1, 1))
        self.expect([(18, "call", 1), (20, "result", 1)], 1)
        self.now += 31000
        self.expect([])

    def test_fork_replay_is_not_a_second_performance(self):
        self.append(self.line(5, "session_meta", id="a"), self.line(10, label="task_started"))
        self.append(self.line(11, "session_meta", id="b", source={"subagent": {"thread_spawn": {}}}),
                    self.line(11, "session_meta", id="a"),
                    self.line(12, label="task_started"),
                    self.line(13, "response_item", "function_call"),
                    self.line(14, label="thread_settings_applied", thread_id="b"),
                    self.line(15, label="task_started"),
                    self.line(16, label="task_complete"),
                    path=self.folder / "rollout-b.jsonl")
        self.expect([(10, "start", 1), (15, "spawn", 2), (16, "join", 2)], 1)

    def test_large_fork_seek_preserves_parent_boundary(self):
        self.append(self.line(5, "session_meta", id="a"), self.line(10, label="task_started"),
                    self.line(13, "response_item", "function_call"))
        child = self.folder / "rollout-b.jsonl"
        self.append(self.line(11, "session_meta", id="b", source={"subagent": {"thread_spawn": {}}}),
                    self.line(11, "session_meta", id="a"),
                    self.line(-6000, "response_item", "message", text="x" * 1000) * 300,
                    self.line(12, label="thread_settings_applied", thread_id="a"),
                    self.line(13, "response_item", "function_call"), path=child)
        self.expect([(10, "start", 1), (13, "call", 1)], 1)
        self.append(self.line(14, label="thread_settings_applied", thread_id="b"),
                    self.line(15, label="task_started"), self.line(16, label="task_complete"),
                    path=child)
        self.expect([(15, "spawn", 2), (16, "join", 2)], 1)
        self.expect([], 1)

    def test_large_fork_seek_after_own_settings(self):
        self.append(self.line(-9000, "session_meta", id="b", source={"subagent": {}}),
                    self.line(-8000, "session_meta", id="a"),
                    self.line(-7000, label="thread_settings_applied", thread_id="b"),
                    self.line(-6000, "response_item", "message", text="x" * 1000) * 300,
                    self.line(10, label="task_started"))
        self.expect([(10, "spawn", 1)], 1)

    def test_index_hints_are_read_only_and_confined(self):
        child = self.folder / "indexed.jsonl"
        outside = self.home / "rollout-outside.jsonl"
        self.append(self.line(6, label="task_started"), path=outside)
        self.append(self.line(9, label="task_started"), path=child)
        with closing(sqlite3.connect(self.home / "state_5.sqlite")) as db:
            db.executescript("CREATE TABLE threads(id,rollout_path,updated_at_ms);"
                             "CREATE TABLE thread_spawn_edges(child_thread_id,parent_thread_id);"
                             "INSERT INTO thread_spawn_edges VALUES('b','a');")
            db.executemany("INSERT INTO threads VALUES(?,?,?)",
                           [("b", str(child), self.now), ("c", str(outside), self.now)])
            db.commit()

        def snapshot():
            return {p: (p.stat().st_mtime_ns, p.read_bytes()) for p in self.home.rglob("*") if p.is_file()}

        before = snapshot()
        self.expect([(9, "spawn", 1)], 1)
        self.expect([], 1)
        self.assertEqual(snapshot(), before)

    def test_invalid_index_and_large_existing_task(self):
        (self.home / "state_8.sqlite").write_bytes(b"unavailable")
        self.append(self.line(-9000, label="task_started"),
                    self.line(-8000, "response_item", "message", text="x" * 750) * 260,
                    b"invalid\n",
                    self.line(32, label="token_count", info={
                        "total_token_usage": {"output_tokens": 100000},
                        "last_token_usage": {"output_tokens": 9}}))
        events = self.expect([(32, "tokens", 1)], 1)
        self.assertLess(events[0]["value"], .75)

    def test_rotation_overlapping_replay_and_new_agent(self):
        old = self.line(10, "response_item", "function_call")
        meta = self.line(2, "session_meta", id="a")
        self.append(meta, old)
        self.expect([(10, "call", 1)], 1)
        self.path.rename(self.folder / "rollout-moved.jsonl")
        self.append(meta, old, self.line(40, "response_item", "function_call_output"))
        self.append(self.line(23, label="task_started"), path=self.folder / "rollout-new.jsonl")
        self.expect([(23, "start", 2), (40, "result", 1)], 2)
        self.expect([], 2)

    def test_unavailable_home_and_no_io_after_close(self):
        other = Activity(self.home / "missing")
        warning = other.poll()["warning"]
        self.assertTrue(warning)
        self.assertNotIn(str(self.home), warning)
        other.close()
        self.append(self.line(1, label="task_started"))
        self.expect([(1, "start", 1)], 1)
        self.activity.close()
        self.activity.close()
        with patch("activity.os.scandir", side_effect=AssertionError("unexpected scan")):
            self.expect([])

    def test_link_is_never_an_input(self):
        outside = self.home / "rollout-other.jsonl"
        self.append(self.line(10, label="task_started"), path=outside)
        try:
            self.path.symlink_to(outside)
        except (NotImplementedError, OSError):
            # Restricted Windows accounts can still exercise the reparse guard.
            original = Path.lstat
            def reparse(path):
                if path == self.home / "sessions":
                    return SimpleNamespace(st_mode=stat.S_IFDIR, st_file_attributes=0x400)
                return original(path)
            with patch.object(Path, "lstat", reparse):
                result = self.activity.poll()
                self.assertTrue(result["warning"])
                self.assertEqual(result["events"], [])
            return
        self.expect([])

    def test_old_chat_resumes_without_index_or_ordinal(self):
        self.append(self.line(-120000, label="task_started"))
        os.utime(self.path, (1, 1))
        self.expect([])
        row = json.loads(self.line(26, "response_item", "function_call"))
        row.pop("ordinal")
        self.append(json.dumps(row, separators=(",", ":")).encode() + b"\n")
        os.utime(self.path, (1, 1))
        self.expect([(26, "call", 1)], 1)

    def test_explicit_new_session_resets_agent_numbers(self):
        self.append(self.line(4, label="task_started"))
        other = self.folder / "rollout-b.jsonl"
        self.append(self.line(5, label="task_started"), path=other)
        self.expect([(4, "start", 1), (5, "start", 2)], 2)
        self.activity.close()
        self.activity = Activity(self.home)
        self.addCleanup(self.activity.close)
        self.now += 500
        self.append(self.line(502, "response_item", "function_call"), path=other)
        self.expect([(2, "call", 1)], 1)


if __name__ == "__main__":
    unittest.main()
