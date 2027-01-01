# Agent Sonification

Hear your Codex agents at work while you focus on something else. This local studio turns their activity into music on seven tracks.

When an agent calls a tool, the hi-hats can pick up extra hits. When the result comes back, the synth can change the last note of its reply. Try the built-in demo without connecting Codex, then record a section you like as a stereo WAV.

[Quick start](#try-the-demo) · [Live Codex events](#connect-your-own-codex-agents) · [Recording](#save-the-sound-or-replay-the-events) · [Feedback](#share-an-idea)

## Try the demo

You need **Python 3.11 or later** and a desktop browser with Web Audio, AudioWorklet and 48 kHz playback. The studio uses the Python standard library. You can run it without a build step, npm, an account or an API key.

1. Choose **Code → Download ZIP** on GitHub and extract the archive, or clone the repository with `git clone https://github.com/ZarksisBrake/agent-sonification.git`.
2. Open a terminal in the folder containing `studio.py` and run the command for your system.

   | System | Command |
   | --- | --- |
   | Windows | `py -3 studio.py` |
   | macOS or Linux | `python3 studio.py` |
   | Any system where `python` runs Python 3.11+ | `python studio.py` |

3. Keep the terminal open. If the browser doesn't open automatically, use the private local address printed in the terminal. Opening the HTML file directly won't work.
4. Start at low volume. The interface is in Russian. Leave the **first option** selected in the top-left menu and click the green **▶** button. This mode uses only the [synthetic example](web/example.json).

**Listen for track G.** At the default 128 BPM, you'll hear two short pulses and a falling tone in each of the first three phrases. From **22.5 to 30 seconds**, the scanner falls silent while the beat continues. That's the fourth group in the demo. It contains no events or active agents. The four groups repeat as the music develops over a 12-phrase cycle.

Click **■** to stop playback. Press **Ctrl+C** in the terminal to shut down the server. Add `--no-browser` to the launch command if you prefer to open the page yourself.

## Connect your own Codex agents

Stop the demo. Pick the **second option**, marked **Codex**, from the same menu and click **▶**. Give Codex a task or let an existing task continue. The studio starts reading new events at that point. It doesn't launch or control agents.

You can switch tabs and keep working. A background Python thread collects events, and the browser plays the music. Keep the studio tab open. Closing or freezing the tab, or putting the computer to sleep, can interrupt playback. If the next phrase is late, the mixer repeats the previous one.

| Top bar control | What it does |
| --- | --- |
| **▶** or **Space** while stopped | Start the selected source. |
| Button between **▶** and **■** | Pause the music and disconnect the source. Click again to resume from the current time. A prepared phrase stays in memory. Events during the pause are skipped. |
| **■** or **Space** while running | Stop playback and finish any active recording. |
| **●** next to **WAV**, or **Enter** during playback | Start or finish a recording while the music continues. |

### If the event count stays at zero

The status line above track A shows new events, active agents and the session total. The music keeps playing during quiet periods, so check the counters to confirm that events are arriving.

- Codex must be installed and writing local sessions. Look for recent `rollout-*.jsonl` files under `sessions`.
- The studio uses `CODEX_HOME` or the `.codex` directory in your home folder. To override it, append `--codex-home "path to your Codex folder"` to the launch command. Choose the local folder **containing** `sessions`.
- A separate profile, disabled history, a different log format or a remote agent without local logs can leave the counter at zero.

## Play the seven tracks

| Track | Sound | What to listen for |
| --- | --- | --- |
| A | Kick, clap and hi-hats | Tool calls accent the hats and can add extra hits. |
| B | Bass | Task starts, stops and bursts of token activity change the offbeat notes. |
| C | Plucked synth | Tool results and messages between agents can change how a melody ends. |
| D | Drone | When a child agent starts or finishes, a pair of pulses can rise out of the drone. |
| E | Atmospheric pad | Activity changes the level and tone of the background. |
| F | Sweep | A rising sound leads into a change of phrase. |
| G | Scanner | Two pulses and a falling tone play once per phrase with events or active agents. |

Each phrase spans **four bars**, or **7.5 seconds at 128 BPM**. The engine places events on 64 steps. Several events on one step strengthen a single accent up to a limit. A busy agent can change the rhythm without speeding up the beat.

The engine starts preparing the next phrase about halfway through the current one. Later events and changes to tempo or key can take effect one phrase later. Use the **BPM** field or the mouse wheel over it to set 80–160 BPM. The menu next to it sets the root of the minor key. Replay takes both settings from the saved performance.

### Mix live

The two buttons before each volume slider are **On/Off** and **Solo**, in that order. Try the second button on G to isolate the scanner. Click again to hear the full mix.

Click outside input fields and menus before using shortcuts. Use **1–4** on the top row or numeric keypad for **A–D**, and **7–9 on the numeric keypad** for **E–G**. Tap to toggle a track. Hold for at least 200 ms to play it until release. Releasing a held key turns the track off even if it was already on.

### Play your own samples

1. With playback stopped, click the track name next to its letter. The first button in the expanded row opens the file picker. The second restores the built-in instrument.
2. Pick an audio file your browser can decode. The file must be 0.04–120 seconds long and no larger than 24 MiB. The first two channels are used. Mono plays on both sides.
3. Set the start and end in seconds using the two number fields. You can select up to 20 seconds.
4. The checkbox controls looping. With looping on, short clips trigger as individual hits and longer clips repeat. With it off, a clip plays once per pass. A short clip starts again in the next phrase. A longer one spans as many phrases as it needs before restarting.
5. The last menu controls the sample's role. The first option follows the track's rhythm. The second gives the clip a freer rhythm. Both modes shape the level and tone in response to activity.

## Save the sound or replay the events

### Keep the exact mix as WAV

During playback, press **Enter** to start recording. Press **Enter** again to finish the take without stopping playback. Below G, use the audio player to listen and the **WAV** link to download `mix.wav`.

The recorder captures the mixer's stereo output, including volume changes and solos, as **48 kHz, 24-bit PCM**. A take lasts up to 120 seconds, about 35 MB. At the limit, recording ends and playback continues. Download the take before finishing another one, reloading the page or closing the tab.

### Rebuild a performance from JSON

The button with a phrase count below the tracks downloads `events.json`. The file contains up to the last 96 phrases that started during the current run, independently of WAV recording. Download it before starting another run.

1. Stop playback and choose the **third source option**, marked **JSON**.
2. Use the **JSON** button beside the menu to load a studio event file up to 6 MiB.
3. Click **▶**. After the last phrase, playback starts again at the first.

Replay rebuilds the synthesized parts, tempo, key and starting levels of each phrase. It omits manual adjustments within a phrase, the exact stop time and the audio files themselves.

For custom samples, the log stores only which tracks used them, as a seven-bit mask. Assign your files and selections again, then tick the checkbox below the top bar to allow them on the marked tracks. By default, replay uses the built-in instruments. Changing the source or loading another log clears that permission.

## What stays on your computer

The server listens on a free port on `127.0.0.1`. Its temporary address includes an access token. Keep that address private and leave the server on the local machine. The studio makes no requests to external services and needs no camera or microphone access. Selected audio and unsaved takes stay in the tab's memory.

- **Local files.** The read-only adapter checks limited portions of JSONL headers and metadata. It expects a time-zone-aware `timestamp`, optional `ordinal`, then `type` and `payload`. It doesn't parse the text of conversations, commands or tool results. Original logs stay in place.
- **Agent counts.** An optional read-only SQLite index helps identify child sessions. Recent changes may be missing, so the count is approximate. A session counts as active if it produced an event in the last 30 seconds and hasn't since ended.
- **Browser data.** The adapter sends relative milliseconds, event type, a temporary agent number and signal strength, plus summary counts and connection status. The queue keeps the latest 512 events. If the tab loses contact, the server closes the idle source after about 45 seconds.
- **Sharing.** JSON timing is relative to the first event in each phrase. It can still reveal patterns in your work. Review a log before sharing it. A WAV includes any of your own samples that played in the mix.

## Change the music

Try editing `CALL` or `REPLY` in [web/engine.js](web/engine.js). Each group of four numbers sets the step within a bar, scale degree, length in steps and accent. Change the last number of one note, save the file and reload the tab. Solo track C in the demo to hear the difference. Download any takes you want to keep before reloading. Restart the server after changing Python code.

| File | Responsibility |
| --- | --- |
| [activity.py](activity.py) | Read local event metadata, filter records and assign temporary agent numbers |
| [studio.py](studio.py) | Serve the page, connect on request, queue events and disconnect idle sources |
| [web/engine.js](web/engine.js) | Arrange a 12-phrase cycle, synthesize the seven tracks and process samples |
| [web/mixer.js](web/mixer.js) | Keep audio time, switch phrases, mix levels, limit peaks and encode WAV |
| [web/score.js](web/score.js) | Validate and serialize the performance log |
| [web/app.js](web/app.js) | Manage playback, controls, keyboard input and waveforms |

### Run the tests

Run these commands from the project root. Substitute `py -3` or `python3` for `python` if needed.

The adapter and server tests use the Python standard library.

```sh
python -B -m unittest discover -s tests
```

The engine, mixer and replay tests require Node.js 22 or later. No npm packages are needed.

```sh
node --test tests/engine.test.mjs tests/mixer.test.mjs tests/score.test.mjs
```

The optional interface test uses Python Playwright and Chromium, Chrome or Edge. If needed, run `python -m pip install playwright` in a separate virtual environment. With Playwright's Chromium installed, run the following command.

```sh
python -B tests/browser_check.py
```

For another installed browser, append `--browser "path to the browser executable"`. This test runs headlessly with audio output disabled. It uses temporary synthetic sessions, checks event delivery while another tab has focus, and tests pause, WAV capture, JSON replay and permission to use selected samples. It doesn't use your Codex history.

## Share an idea

I'd love to hear what you'd improve, how you'd make the studio run more efficiently, or where else you'd use sound to follow activity. [Open a GitHub issue](https://github.com/ZarksisBrake/agent-sonification/issues/new) and tell me what you tried and what you'd like to hear next.
