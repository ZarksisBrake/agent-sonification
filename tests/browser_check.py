"""Optional silent end-to-end test with Playwright and a local Chromium browser."""
from __future__ import annotations

import argparse
import io
import json
import shutil
import sys
import tempfile
import threading
import time
import wave
from datetime import datetime, timezone
from pathlib import Path

from playwright.sync_api import sync_playwright

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from studio import Studio


def append(path, label, record="event_msg"):
    payload = {"type": label, "arguments": "excluded-test-content", "output": "excluded-test-content"}
    row = {"timestamp": datetime.now(timezone.utc).isoformat(), "type": record, "payload": payload}
    with path.open("a", encoding="utf-8") as f:
        f.write(json.dumps(row) + "\n")


def check(page, srv, folder):
    issues = []
    page.set_default_timeout(10000)
    page.on("pageerror", lambda e: issues.append(type(e).__name__))
    page.on("response", lambda r: issues.append(r.status) if r.status >= 400 else None)

    def guard(route):
        req = route.request
        if req.url.startswith("blob:"):
            return route.continue_()
        if req.url.startswith(srv.url):
            if req.method == "GET":
                return route.continue_()
            if req.url == srv.url + "source" and set(req.post_data_json) <= {"action", "session"}:
                return route.continue_()
        issues.append("unexpected request")
        route.abort()

    page.context.route("**/*", guard)
    page.goto(srv.url)

    def wait(expr, seconds=15):
        limit = time.monotonic() + seconds
        while not page.evaluate(expr):
            if issues or time.monotonic() > limit:
                raise AssertionError((expr, issues, page.locator("#notice").text_content()))
            page.wait_for_timeout(75)

    def click(key):
        page.locator("#" + key).click()

    def wait_for_played_events(total):
        # Polling and phrase rendering are asynchronous. A phrase can be
        # ready before polling finishes. Allow that phrase and the one
        # prepared afterwards to reach the mixer before pausing or stopping.
        wait(f"document.querySelector('#status').textContent.endsWith('получено {total}')")
        current = "Number(document.querySelector('#part').textContent.split(' ')[1])"
        index = page.evaluate(current)
        assert isinstance(index, int) and index > 0
        wait(f"{current} >= {index + 2}", 48)

    def press(key):
        page.evaluate("document.activeElement?.blur()")
        page.keyboard.press(key, delay=40)

    def download(key, name):
        with page.expect_download() as pending:
            click(key)
        dest = folder / name
        pending.value.save_as(dest)
        return dest

    wait("document.querySelectorAll('.lane').length === 7")
    assert not srv.sessions
    press("Space")
    wait("!document.querySelector('#record').disabled")
    assert not srv.sessions
    assert "Демо" in page.locator("#status").inner_text()
    press("2")
    assert page.locator(".gate").nth(1).get_attribute("aria-pressed") == "false"
    press("2")
    press("Space")
    wait("!document.querySelector('#start').disabled")
    print("Demo and lane controls OK", flush=True)

    path = folder / "sessions" / "rollout-test.jsonl"
    append(path, "task_started")
    page.select_option("#source", "codex")
    assert not srv.sessions
    click("start")
    wait("!document.querySelector('#record').disabled")
    assert len(srv.sessions) == 1
    press("Enter")
    wait("document.querySelector('#record').classList.contains('on')")
    # Playwright normally forces focus on every page, including background tabs.
    cdp = page.context.new_cdp_session(page)
    cdp.send("Emulation.setFocusEmulationEnabled", {"enabled": False})
    second = page.context.new_page()
    second.bring_to_front()
    wait("!document.hasFocus()")
    state = page.evaluate("document.visibilityState")
    append(path, "function_call", "response_item")
    append(path, "function_call_output", "response_item")
    wait_for_played_events(2)
    assert not page.evaluate("document.hasFocus()")
    print("Unfocused tab visibility:", state, "->", page.evaluate("document.visibilityState"), flush=True)
    second.close()
    page.bring_to_front()
    cdp.detach()
    press("Enter")
    wait("!document.querySelector('#download').hidden")
    assert not page.locator("#pause").is_disabled()
    first = download("download", "result.wav")
    with wave.open(str(first)) as w:
        assert (w.getframerate(), w.getsampwidth(), w.getnchannels()) == (48000, 3, 2)
        frames = w.getnframes()
        assert frames > 48000 * 5
        assert any(w.readframes(frames))
    print("Unfocused event delivery and WAV OK:", frames, "frames", flush=True)

    click("pause")
    wait("document.querySelector('#status').textContent.includes('выключен')")
    assert not srv.sessions
    append(path, "custom_tool_call", "response_item")
    page.wait_for_timeout(120)
    click("pause")
    wait("!document.querySelector('#pause').disabled")
    append(path, "task_complete")
    wait_for_played_events(3)
    click("stop")
    wait("!document.querySelector('#start').disabled")
    assert not srv.sessions
    data = download("saveLog", "events.json")
    text = data.read_text(encoding="utf-8")
    doc = json.loads(text)
    assert "excluded-test-content" not in text and "rollout" not in text
    kinds = [e["kind"] for p in doc["phrases"] for e in p["events"]]
    assert kinds == ["call", "result", "stop"], kinds
    print("Pause, restart, private event replay file OK:", kinds, flush=True)
    page.locator("#listen").evaluate("(a) => a.play()")
    wait("document.querySelector('#listen').currentTime>0.04")
    page.locator("#listen").evaluate("(a) => a.pause()")
    page.select_option("#source", "replay")
    page.locator("#logFile").set_input_files(data)
    wait("!document.querySelector('#start').disabled")
    click("start")
    wait("document.querySelector('#status').textContent.includes('Повтор')")
    assert not srv.sessions
    click("record")
    page.wait_for_timeout(480)
    click("stop")
    wait("!document.querySelector('#start').disabled")
    assert not srv.sessions
    with wave.open(str(download("download", "replay.wav"))) as w:
        assert 1000 < w.getnframes() < frames
    print("WAV preview, JSON playback and second take on Stop OK", flush=True)
    # A private clip left in a lane must never override an ordinary score.
    data = io.BytesIO()
    with wave.open(data, 'wb') as w:
        w.setparams((1, 2, 48000, 0, 'NONE', 'PCM'))
        w.writeframes(bytes(96000))
    page.locator('.lane input[type=file]').first.set_input_files({
        "name": "silent.wav", "mimeType": "audio/wav", "buffer": data.getvalue()})
    wait("!document.querySelector('.choose').disabled")
    assert 'Сэмпл' in page.locator('.detail small').first.inner_text()
    for i, (custom, allowed, silent) in enumerate([
            (False, False, False), (True, False, False), (True, True, True)]):
        packet = dict(doc["phrases"][0], levels=[1, 0, 0, 0, 0, 0, 0], custom=custom)
        if custom:
            packet['mask'] = 1
        document = json.dumps({"version": 1, "phrases": [packet]}).encode()
        page.locator('#logFile').set_input_files({
            "name": "score.json", "mimeType": "application/json", "buffer": document})
        wait("!document.querySelector('#start').disabled")
        assert not page.locator('#useFiles').is_checked()
        if allowed:
            page.locator('#useFiles').check()
        click('start')
        wait("!document.querySelector('#record').disabled")
        click('record')
        page.wait_for_timeout(720)
        click('stop')
        wait("!document.querySelector('#start').disabled")
        with wave.open(str(download('download', f"consent-{i}.wav"))) as w:
            assert w.getnframes() > 20000
            assert any(w.readframes(w.getnframes())) != silent
        assert not srv.sessions
    assert not issues, issues
    print("Replay excludes selected audio until enabled for specific lanes", flush=True)


def main():
    args = argparse.ArgumentParser()
    args.add_argument("--browser", help="path to an installed Chromium-based browser")
    exe = args.parse_args().browser or shutil.which("chromium") or shutil.which("msedge")
    if not __debug__:
        raise RuntimeError("Enable assertions")
    with tempfile.TemporaryDirectory() as tmp, Studio(Path(tmp)) as srv:
        folder = Path(tmp)
        (folder / "sessions").mkdir()
        thread = threading.Thread(target=srv.serve_forever, daemon=True)
        thread.start()
        try:
            with sync_playwright() as pw:
                br = pw.chromium.launch(headless=True, executable_path=exe, ignore_default_args=[
                    "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding",
                    "--disable-background-timer-throttling"], args=[
                    "--mute-audio", "--disable-audio-output", "--disable-background-networking",
                    "--disable-sync", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"])
                try:
                    context = br.new_context(service_workers="block", viewport={"width": 1366, "height": 940})
                    page = context.new_page()
                    check(page, srv, folder)
                finally:
                    br.close()
        finally:
            srv.shutdown()
            thread.join(5)


if __name__ == "__main__":
    main()
