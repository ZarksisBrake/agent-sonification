"""Explicitly started, read-only local activity for Python 3.11 or later.

Only fixed metadata headers are recognized. No JSON message, tool argument or
result is deserialized. The caller owns polling and the lifetime of Activity.
"""
from __future__ import annotations

import math
import mmap
import os
import re
import sqlite3
import stat
import threading
import time
from collections import OrderedDict
from contextlib import closing
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path

__all__ = ["Activity"]

_HEADER = re.compile(
    rb'\s*\{\s*"timestamp"\s*:\s*"([0-9T:.+Z-]{18,40})"\s*,\s*'
    rb'(?:"ordinal"\s*:\s*\d+\s*,\s*)?"type"\s*:\s*"([a-z_]{1,64})"\s*,\s*'
    rb'"payload"\s*:\s*\{\s*'
)
_TYPE = re.compile(rb'"type"\s*:\s*"([a-z_]{1,64})"')
_ID = re.compile(rb'"id"\s*:\s*"([\w-]{1,128})"')
_THREAD = re.compile(rb'"thread_id"\s*:\s*"([\w-]{1,128})"')
_SUBAGENT = re.compile(rb'"source"\s*:\s*\{\s*"subagent"\s*:')
_USAGE = re.compile(rb'"usage"\s*:\s*\{')
_LAST = re.compile(rb'"last_token_usage"\s*:\s*\{')
_COUNT = re.compile(rb'"output_tokens"\s*:\s*(\d{1,15})\b')
_TOOLS = {
    b"function_call": "call", b"custom_tool_call": "call",
    b"function_call_output": "result", b"custom_tool_call_output": "result",
}
_LEVEL = {
    "start": 1.0, "spawn": .94, "call": .78, "result": .54,
    "message": .68, "stop": .62, "abort": .88, "join": .56,
}
_END = {"stop", "abort", "join"}
_MISSING = "Папка сеансов Codex недоступна."
_PARTIAL = "Часть событий сейчас недоступна."


def _plain(info):
    return not (stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & 0x400)


def _key(path):
    # Match the two Windows spellings lexically. Never open an index-supplied path.
    text = os.fspath(path)
    if os.name == "nt" and text.startswith("\\\\?\\"):
        text = text[4:]
    return os.path.normcase(os.path.normpath(text))


def _hints(home, since):
    """The optional index only supplies identity and parent/child hints.

    An immutable SQLite connection never creates WAL, shared memory or lock
    files. It can miss uncheckpointed entries, so discovery uses the directory.
    """
    try:
        candidates = []
        for path in home.glob("state_*.sqlite"):
            version = path.stem[6:]
            info = path.lstat()
            if version.isdigit() and _plain(info) and stat.S_ISREG(info.st_mode):
                candidates.append((int(version), path))
        if not candidates:
            return {}
        uri = max(candidates)[1].as_uri() + "?mode=ro&immutable=1"
        with closing(sqlite3.connect(uri, uri=True, timeout=.1)) as db:
            db.execute("PRAGMA query_only=ON")
            db.execute("PRAGMA trusted_schema=OFF")
            db.execute("PRAGMA temp_store=MEMORY")
            tables = {r[0] for r in db.execute(
                "SELECT name FROM sqlite_master WHERE type='table'")}
            if "threads" not in tables:
                return {}
            columns = {r[1] for r in db.execute("PRAGMA table_info(threads)")}
            if not {"id", "rollout_path"} <= columns:
                return {}
            child = "0"
            if "thread_spawn_edges" in tables:
                child = ("EXISTS(SELECT 1 FROM thread_spawn_edges e "
                         "WHERE e.child_thread_id=t.id)")
            sql = f"SELECT t.id, t.rollout_path, {child} FROM threads t"
            args = ()
            if "updated_at_ms" in columns:
                sql += " WHERE t.updated_at_ms>=?"
                args = (since - 60000,)
            elif "updated_at" in columns:
                sql += " WHERE t.updated_at>=?"
                args = (since // 1000 - 60,)
            return {_key(path): (ident, bool(is_child))
                    for ident, path, is_child in db.execute(sql, args)
                    if isinstance(path, str) and isinstance(ident, str)}
    except (sqlite3.Error, OSError, ValueError):
        return {}


def _stamp(header):
    dt = datetime.fromisoformat(header[1].decode("ascii"))
    if dt.tzinfo is None:
        raise ValueError
    return int(dt.timestamp() * 1000 + .5)


def _seek(data, since):
    # Jump close to the new tail in a long-running chat. Keep a short margin
    # for batched writes. The time filter is still applied to every event.
    lo, hi = 0, len(data)
    while hi - lo > 65536:
        mid = (hi + lo) // 2
        pos = data.find(b"\n", mid, hi) + 1
        if not pos or pos >= hi:
            hi = mid
            continue
        header = _HEADER.match(data, pos, min(hi, pos + 256))
        try:
            older = header and _stamp(header) < since - 3000
        except (ValueError, OSError, OverflowError):
            older = False
        if older:
            lo = pos
        else:
            hi = mid
    return lo


@dataclass
class _Tail:
    identity: str
    child: bool
    offset: int = 0
    replay: bool = False
    usage: bool = False
    ended: bool = False
    file_id: tuple = ()

    def metadata(self, data, end):
        head = _HEADER.match(data, 0, min(end, 256))
        if head and head[2] == b"session_meta":
            marker = _ID.match(data, head.end(), min(end, 512))
            if marker:
                self.identity = marker[1].decode("ascii")
            if _SUBAGENT.search(data, head.end(), min(end, 1024)):
                self.child = True

    def own_settings(self, data, start, end):
        key = _THREAD.search(data, start, min(end, start + 384))
        return key and key[1].decode("ascii") == self.identity

    def replay_before(self, data, offset):
        # A time seek may land in a child's inherited history. Walk back
        # by line headers until the last boundary, without decoding bodies.
        while offset:
            end = offset - 1
            offset = data.rfind(b"\n", 0, end) + 1
            head = _HEADER.match(data, offset, min(end, offset + 256))
            if not head:
                continue
            if head[2] == b"session_meta":
                return offset != 0
            if head[2] == b"event_msg":
                start = head.end()
                tag = _TYPE.match(data, start, min(end, start + 96))
                if (tag and tag[1] == b"thread_settings_applied"
                        and self.own_settings(data, start, end)):
                    return False
        return False

    def event(self, data, pos, end, since, now):
        head = _HEADER.match(data, pos, min(end, pos + 256))
        if not head:
            return
        record = head[2]
        start = head.end()
        tag = _TYPE.match(data, start, min(end, start + 96))
        label = tag[1] if tag else None
        # Forked sessions can replay a parent's whole conversation after
        # a second session_meta. Ignore it until the child's own settings.
        if record == b"session_meta":
            self.replay = pos != 0
            return
        if self.replay:
            if (record == b"event_msg" and label == b"thread_settings_applied"
                    and self.own_settings(data, start, end)):
                self.replay = False
                self.ended = False
            return

        level = None
        if record == b"event_msg" and label == b"task_started":
            self.ended = self.usage = False
            kind = "spawn" if self.child else "start"
        elif self.ended:
            return
        elif record == b"event_msg" and label in (b"task_complete", b"turn_aborted"):
            kind = "join" if self.child else "stop" if label == b"task_complete" else "abort"
            self.ended = True
        elif record == b"response_item" and label in _TOOLS:
            kind = _TOOLS[label]
        elif record == b"inter_agent_communication_metadata":
            kind = "message"
        elif record == b"token_usage_record" or (
            record == b"event_msg" and label == b"token_count" and not self.usage
        ):
            self.usage = record == b"token_usage_record"
            marker = (_USAGE if self.usage else _LAST).search(data, start, min(end, start + 1024))
            if not marker:
                return
            count = _COUNT.search(data, marker.end(), min(end, marker.end() + 256))
            if not count or not int(count[1]):
                return
            # Quantized logarithmic intensity, never the actual token count.
            level = min(16, round(3 + 13 * math.log1p(int(count[1])) / math.log(2049))) / 16
            kind = "tokens"
        else:
            return
        stamp = _stamp(head)
        if since <= stamp <= now + 1000:
            return stamp - since, self.identity, kind, _LEVEL[kind] if level is None else level

    def read(self, path, since, now, events):
        # Length, not mtime, detects open Windows writers. Leave a partial
        # line pending until its newline arrives on a subsequent poll.
        info = path.lstat()
        if not _plain(info) or not stat.S_ISREG(info.st_mode):
            raise ValueError
        file_id = (info.st_dev, info.st_ino)
        if self.file_id != file_id or info.st_size < self.offset:
            self.offset = 0
            self.replay = self.usage = self.ended = False
            self.file_id = file_id
        if info.st_size == self.offset:
            return
        with path.open("rb") as handle, mmap.mmap(
            handle.fileno(), info.st_size, access=mmap.ACCESS_READ
        ) as data:
            if not self.offset:
                first = data.find(b"\n", 0, 1024)
                self.metadata(data, 1024 if first < 0 else first)
                self.offset = _seek(data, since)
                self.replay = self.replay_before(data, self.offset)
            while self.offset < len(data):
                pos = self.offset
                end = data.find(b"\n", pos)
                if end < 0:
                    break
                self.offset = end + 1
                try:
                    event = self.event(data, pos, end, since, now)
                except (ValueError, OSError, OverflowError):
                    continue
                if event:
                    events.append(event)


def _files(folder, depth=0):
    # A flat folder and the standard year/month/day tree are both supported.
    with os.scandir(folder) as entries:
        for item in entries:
            if item.is_symlink():
                continue
            if depth < 3 and item.is_dir(follow_symlinks=False):
                if _plain(item.stat(follow_symlinks=False)):
                    yield from _files(item.path, depth + 1)
            elif item.name.endswith(".jsonl") and item.is_file(follow_symlinks=False):
                info = item.stat(follow_symlinks=False)
                if _plain(info):
                    yield Path(item.path), info


class Activity:
    """One explicitly started session. Poll from the caller's local event loop."""

    def __init__(self, home: Path):
        self._home = Path(home).absolute()
        self._start = time.time_ns() // 1_000_000
        self._lock = threading.Lock()
        self._closed = False
        self._tails = {}
        self._sizes = {}
        self._agents = {}
        self._recent = {}
        self._seen = OrderedDict()

    def poll(self):
        """Return only relative event times, temporary numbers and sound controls."""
        with self._lock:
            if self._closed:
                return dict(events=[], active=0, warning="")
            now = time.time_ns() // 1_000_000
            folder = self._home / "sessions"
            pending = []
            warning = ""
            try:
                if (self._home.drive.startswith("\\\\") or not _plain(self._home.lstat())
                        or not _plain(folder.lstat())):
                    raise ValueError
                hints = None
                for path, info in _files(folder):
                    if path not in self._tails:
                        previous = self._sizes.get(path)
                        self._sizes[path] = info.st_size
                        if previous == info.st_size:
                            continue
                        if hints is None:
                            hints = _hints(self._home, self._start)
                        hint = hints.get(_key(path))
                        if not hint and not path.name.startswith("rollout-"):
                            continue
                        if not hint and previous is None and info.st_mtime_ns // 1_000_000 < self._start - 3000:
                            continue
                        self._tails[path] = _Tail(*(hint or (path.name, False)))
                    try:
                        self._tails[path].read(path, self._start, now, pending)
                    except (OSError, ValueError, OverflowError):
                        warning = _PARTIAL
            except (OSError, ValueError):
                warning = _MISSING
            events = []
            for ms, identity, kind, value in sorted(pending, key=lambda e: e[0]):
                agent = self._agents.setdefault(identity, len(self._agents) + 1)
                key = (ms, agent, kind, value)
                if key in self._seen:
                    continue
                self._seen[key] = None
                if len(self._seen) > 8192:
                    self._seen.popitem(last=False)
                if ms >= self._recent.get(agent, (-1, False))[0]:
                    self._recent[agent] = (ms, kind not in _END)
                events.append(dict(ms=ms, kind=kind, agent=agent, value=value))
            cutoff = now - self._start - 30000
            active = sum(1 for ms, on in self._recent.values() if on and ms >= cutoff)
            return dict(events=events, active=active, warning=warning)

    def close(self):
        """Forget all session identifiers and stop all future reads."""
        with self._lock:
            self._closed = True
            self._home = None
            self._tails.clear()
            self._sizes.clear()
            self._agents.clear()
            self._recent.clear()
            self._seen.clear()
