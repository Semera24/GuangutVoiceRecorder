# Weraje Ale - Name Recorder

A local recorder for the app's voice pack: **one word per recording**, saved straight away under that
word's code (`n10.wav` = ሃፍቶም). A slip only ever affects the one word on screen, so labels can't shift
like they did when one long take was chopped up.

The name list, the Meron clips (`data/`) and your recordings (`recordings/`, `export/`) are real
names and voices. They are in `.gitignore` and never go to GitHub: the repo holds the code only.
Copy the `data/` folder from the old computer by hand (USB stick or AirDrop).

## Start on a Mac

1. Install Node 22 or newer from <https://nodejs.org>.
2. Copy the `data/` folder (about 27 MB) into this folder, next to `server.mjs`.
3. In Terminal: `cd` into this folder, then run `node server.mjs`. Open <http://localhost:8890> in Chrome.

For "PC sound", play the AI in a Chrome tab, pick that tab when sharing and turn on "Share tab audio".

### Record the Claude desktop app directly (Mac)

In **AI batch**, pick **Claude app (Mac)**. The server runs a small helper (`mac/apptap.swift`) that taps only
the Claude app's sound with Core Audio process taps: no microphone, nothing to share, other apps' sounds are left out.
The menu next to it can also pick Chrome or all Mac sound.

- Needs **macOS 14.2 or newer** and Apple's command line tools (`xcode-select --install`, one time).
- The first Start builds the helper into `mac/build/apptap` (about a minute). To build it by hand:
  `xcrun swiftc -O -swift-version 5 -target arm64-apple-macos14.2 -o mac/build/apptap mac/apptap.swift -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker mac/Info.plist`
  (use `x86_64` instead of `arm64` on an Intel Mac).
- macOS asks once to let **Terminal** record system audio: allow it. If the meter stays flat while Claude speaks,
  open System Settings → Privacy & Security → Screen & System Audio Recording, allow Terminal under
  "System Audio Recording Only", quit and reopen Terminal, and start the recorder again.
- Claude only shows up after it has made a sound. If the page says "Waiting for the Claude app", press Claude's
  voice / read-aloud button; recording starts the moment its sound appears.
- Test without the page: `mac/build/apptap list` shows apps using sound; `mac/build/apptap record --match claude > /tmp/t.raw`
  records 32-bit float mono (Ctrl+C to stop).

## Start on Windows

- Double-click **`start.cmd`**, or run `powershell -ExecutionPolicy Bypass -File start.ps1`
- Or run `node server.mjs` and open <http://localhost:8890>

Keep the black window open while you record. To stop, close it or press Ctrl+C. The server only listens
on 127.0.0.1, so other devices can't connect to it. Use Edge or Chrome, and allow the microphone when the browser asks.

On the first start the server imports `names.csv`, `amounts.csv` and the Meron clips from
`Downloads\WerajeAle-voice-data-2026-12-25` into `data/`. After that, the app no longer needs Downloads.
To import again, or to import from another folder: `node import.mjs --from "<folder>"`.

**Priority order:** there are no usage counts, so names follow the CSV order. Amounts are grouped by
type (a = birr, c = cents, h, k, p) and sorted by number. To put the most common names first, write
their codes one per line in `data/priority.txt` and run `node import.mjs` again.

## Workflow

1. **Speaker:** click **+ New speaker** (e.g. "Yonas", "Wife"). Each speaker gets their own folder,
   `recordings/<speaker>/`, with its own progress. Before the first recording, that person ticks the
   consent box and types their name. This is saved in `recordings/<speaker>/consent.json` with the date.
2. **Record:** the word is shown large. Press **Space**, say it once, then pause. Recording stops by
   itself after the pause, or press Space again. Your take plays back, and a warning appears if something
   is off.
3. **Enter** saves the take and moves to the next word. **R** records the word again.

| Key | Record screen | Review screen |
|---|---|---|
| Space | start / stop recording | replay |
| Enter | accept & next | sounds right & next |
| R | retake | - |
| P | play my take (new or saved) | - |
| M | play the Meron (AI) clip | play Meron |
| ← / → | previous / next word | → skip |
| A / X / N | - | OK / needs retake / skip |

**Left panel:** switch between Names and Amounts. Filter by all / not recorded / needs retake / approved.
Search in Ge'ez, Latin or by code, then press Enter to jump to the first match. Click any word to open it.

**Review tab:** a second listener presses **Play next unreviewed**. After each word, press A if it
sounds right or X if it needs a retake. Items marked for retake show up under "Needs retake" in the
record list.

**Progress:** the bar at the top shows approved clips out of all clips. It also estimates the time left
from your own average time per accepted word (6 s until there are 5 samples).

## Timed mode (hands-free, recommended for one speaker)

Open the **Timed** tab. Each word is shown big for a few seconds; just read it out loud. When the time is
up, that piece of audio is cut, trimmed, normalised, checked and saved as `<code>.wav`, and the next word
appears. No keys needed. The microphone stays open for the whole session.

1. Pick the speaker (top left) and the list (Names or Amounts, left panel).
2. Settings: **seconds per word** (default 2.5, 1.5-6), **countdown** before the start (default 3),
   **soft beep** at each new word, **adjust the speed to me**, **word size**.
3. Press **Start timed session**. After the 3-2-1 countdown, read each word as it appears. A green bar
   drains while the word is on screen; the next word is shown small underneath.

Every take is judged automatically (running tally at the top):
- **Saved** - good take.
- **Check** - saved, but clipped, too quiet, too short, or the word touched the start/end of its time
  (maybe cut off). It goes to the retake queue.
- **Missed** - nothing was heard. Goes to the retake queue.
If you are still talking when time runs out, the recorder listens up to 0.6 s longer before cutting.
A short bit of the previous word at the very start of a window is removed automatically.

**Adjust the speed** (on by default): if the word reaches the end of its time twice in a row, the time
grows by 0.5 s. If you finish early 5 times in a row, it shrinks by 0.25 s (never below 1.5 s, and never
tighter than your own recent words + 0.8 s). The current seconds are shown at the top; the last value is
kept as your setting.

| Key | While a timed session runs |
|---|---|
| Space | pause / continue |
| ← | go back one word and say it again |
| R | redo the current word |
| B | bad - retake later. In the first 0.7 s of a word it marks the word you *just said*; later it skips the current word |
| Esc | stop (everything so far is saved) |

**Resume:** start again any time - it continues at the first word without a good take. When the list ends,
a **retake round** starts automatically for all missed / check / bad words. The retake queue is stored in
`recordings/<speaker>/timed.json`; the left-panel filter **Retake queue (timed)** shows it (orange dots).
A good take (timed or manual), or "Sounds right" in Review, removes a word from the queue.

**Import a long recording** (Timed tab, optional): choose one file where the list was read in order with
pauses, and the first word in it. It is split on silence in the browser, each piece is put next to its
word with Play / Meron buttons, odd lengths are flagged, and **-1 / +1** on a row shifts that row and
all rows below. Only ticked pieces are saved; words that already have a good take start unticked.

## AI batch mode (an AI voice reads a short list)

Use this to fill a speaker with an AI voice (ChatGPT, Gemini, ...) quickly: the AI reads 10-21 names
in one go, you record that once, and the app cuts out and saves each name by itself.

1. **Speaker:** make one speaker per AI voice, e.g. **AI ChatGPT** (+ New speaker), so AI takes never mix
   with a real person's voice. The usual consent box appears for a new speaker. Make sure you are allowed
   to use that AI's voice output in the app.
2. Open the **AI batch** tab, pick **Names** (or Amounts) on the left, and set:
   - **Items per batch** - 15 by default, 10-21. Use **Use 3-item test batch** first to verify Claude's pronunciation and the splitter.
   - **Write the names as** - Ge'ez only (best for most AI voices), Ge'ez with a Latin hint in brackets,
     or Latin letters only. Try Ge'ez first; switch if the AI mispronounces a lot.
   - **Pause between names** - about 1 s (default), 1.5 s, 2 s, or 3 s. For your workflow, choose **about 3 seconds**.
   - **Between the names the AI says** - **"Next" before every name** (default, most reliable), **"Next. Next." after every item** (recommended for your workflow), **a number
     before every name** (1, 2, 3 ...), or **nothing - pauses only**. With "Next" the prompt lists it
     exactly so: `Next / name / Next / name ...` - "Next" comes *before* every name, also the first, so
     every name has a marker right in front of it and any talk before the list stays outside. The
     **Next. Next.** mode puts two spoken Next markers after every item, including the last item. With
     numbers the prompt lists `1 / name / 2 / name ...` and asks for the numbers in English.
   - **AI voice label** (optional), e.g. "ChatGPT voice". It is saved with every take.
3. Press **Make batch**. It takes the next words in list order without a good take - same rule as Timed
   mode: approved words and words in the retake queue are skipped, and so are words in other open
   batches. When no new words are left, or with **Take the words from the retake queue** ticked, the batch
   is made from the retake queue instead.
4. Press **Copy prompt** and paste it into the AI app. The prompt asks it to read each item once, slowly,
   in Amharic, with the chosen marker and a pause after every line, and
   to say nothing else. If it starts chatting or skips "Next", tell it: *"Only the lines, exactly as
   written, including Next."*
5. **Record** - choose the sound source (the choice is remembered):
   - **PC sound** (no microphone; recommended when the AI runs on this computer): open the AI in
     **another tab** of Chrome/Edge (or in its app) and paste the prompt, but don't let it read yet.
     Press **Start**. The browser asks what to share: pick the **AI's tab** (or **Entire screen** if the
     AI is a desktop app) and switch on **"Also share tab audio"** / **"Share system audio"**, then
     **Share**. Only the sound is used - the picture is dropped at once. Go to the AI and let it read.
     If the app says *"No sound was shared"*, start again and turn the audio switch on (a single app
     window cannot share sound - pick its tab or the entire screen). Stopping the share in the browser bar
     also stops the recording.
   - **Microphone**: put the phone/speaker 30-50 cm from the PC microphone at medium volume, press
     **Start**, then let the AI read.
   The live line shows how many pieces were heard. Recording stops by itself 4 s after the last name, after
   8 minutes at most, or press **Stop**. **Or** pick a file of the AI reading it (WAV/WebM/MP3/M4A).
   Everything stays in this browser; nothing is uploaded.
6. **Check:** with a marker ("Next" / numbers) the markers are found and removed first (all local sound
   analysis, no speech recognition):
   - "Next" is the same sound every time, so the app learns it from the pieces that sound most alike and
     compares every piece with it. A "Next" run straight into a name ("Next Abebe") is found inside the
     piece and cut off right after the "Next". Numbers all differ, so they are told apart by being short
     and by taking turns with the names.
   - Each marker opens a slot for one name. Extra short sounds in a slot ("okay", a second "next") are
     removed; a slot with two names (a forgotten "Next") is split and both rows are marked to check;
     talk before the first marker is left out (or used as the first name when "Next" was skipped there).
   - Each name becomes its own clip, trimmed tight, so the gap and the marker are gone. The removed
     markers are listed under the table with small play buttons (1, 2, 3 ...).
   - If no marker can be found, the app falls back to the pause method below and says so in a yellow note.
     In numbers mode, if a number was missing or unclear, the order may have slipped: nothing is ticked
     and a yellow note asks you to check. "Next" is more reliable than numbers.
   - Untick **Use the spoken marker** and press **Split again** to split by pauses only.

   Without a marker (pauses only) the recording is split into exactly as many pieces as the batch has words:
   - the silence threshold adapts to the room noise;
   - AI talk before/after the list ("Sure, here are the names...", "Let me know if...") is left out - you
     can play those left-out bits under the table;
   - too many pieces: short noises are dropped, then the closest pieces are joined; too few: the longest
     piece (preferring one with a short silence inside) is cut at its quietest point.
   Every row shows the word, **Play** / **Meron**, a length bar and a **Sure?** badge (sure / likely /
   check). Rows marked *check* (odd length, joined or cut to fit the count, very short, much quieter,
   unusually short pause) are orange and **not ticked**. Press **Play all** and follow the words.
   - **&#9660;** on a row: the AI skipped this word - the pieces move down one row from here (on row 1 it
     also pulls back a first name that was wrongly left out as AI talk).
   - **&#9650;** on a row: this row's piece is junk (cough, extra word) - the pieces below move up.
   - **Bad**: the piece is wrong - the word goes to the retake queue. **Tick confident rows** resets ticks.
   - If the recording had one word-sized extra piece at the start or end ("Okay." / "Done."), a yellow
     note says the words may be off by one and nothing is ticked: listen to the first and last rows, fix
     with the arrows if needed, then press **Tick confident rows**.
   - **AI may talk before / after** + **Split again**: untick it if a real first/last name was left out.
7. **Save ticked:** ticked rows go through the normal save path (trim, normalise to -3 dBFS, 24 kHz,
   quality checks; clipped / too quiet / too short / too long takes are saved but flagged *check*).
   Unticked rows go to the retake queue as *missed*, Bad rows as *bad* - they come back in a retake batch
   or in Timed mode. Takes are stored with `mode: "ai-batch"`, the `voice` label and the `batch` id in
   `status.json`; the Review tab shows "AI: <voice>" next to them.
8. Press **Next batch** for the next prompt straight away.

**Batch history** (bottom of the tab) lists every batch with good takes / total and its state: *open*
(not saved yet), *partly done*, *done*, or *discarded*. **Open** brings a batch back (e.g. to record it
again); **Discard** frees the words of an open batch you won't use. Batches are stored in
`recordings/<speaker>/batches.json`. The full recording itself is not kept, only the saved pieces.

Tips: "Next" mode with PC sound gives the cleanest result. If the AI keeps adding chatter, paste the
prompt again or say "Only the lines, exactly as written". If many rows come out as *check*, a longer pause
(1.5-2 s) usually fixes it. A batch that went
badly is often faster to record again than to fix.

## What happens to each take (in the browser)

- Mono capture with browser echo cancellation, noise suppression and auto-gain off. Uses an
  AudioWorklet, or ScriptProcessor on older browsers.
- Silence at the start and end is cut, keeping 80 ms of padding. The peak is normalised to −3 dBFS
  with a 5 ms fade at each edge. The take is resampled to **24 kHz mono 16-bit WAV**.
- Warnings (you can still accept the take): too quiet, clipped, too long (more than 2.5 s of speech
  for names, 4 s for amounts), too short (less than 0.15 s), noisy (high background level in the cut-away
  silence). No speech at all cannot be saved.
- On Accept, the server writes `recordings/<speaker>/<code>.wav` atomically (temp file, then rename)
  and updates `status.json` (`code → {status, at, durationMs, warnings, takes, reviewed}`). The code is
  the word on screen when you pressed Accept, and it must exist in the CSV list. Re-recording replaces
  only that one file.
- Everything is stored in files on disk, so you can close the browser or restart the PC and carry on
  where you stopped.

## Export (optional voice effect)

Export never changes the originals. It writes `export/<speaker>/<code>.wav`, plus `.mp3` when
`ffmpeg` is on PATH (it is on this PC), and `export/<speaker>/manifest.csv` with
`code, geez, latin_spellings, file, duration`, using the same codes as the app. Only approved items
are exported.

Use the **Export** tab, or the command line:

```
node export.mjs --speaker Yonas                    # no effect
node export.mjs --speaker Yonas --preset deeper    # none | deeper (-2) | brighter (+2) | child (+5)
node export.mjs --speaker Yonas --pitch +2 --speed 1.0
   --no-keep-duration   pitch by plain resampling (speed changes too)
   --no-mp3             WAV only
   --include-retake     also export items marked "needs retake"
```

Pitch shifting runs in plain Node with no libraries. A WSOLA time-stretch keeps the length the same,
then a band-limited resample changes the pitch. "Child-like" (+5) can sound robotic, so listen before
using it.

## Recording tips

- Record in a quiet room: no fan, TV or open window. Soft furnishings help, so a room with curtains or
  a sofa works better than a kitchen.
- Keep the **same mic, the same position and the same distance (~15 cm)** for the whole speaker, across
  every session.
- Speak at your normal, calm "announcement" voice. Say only the word, with no "eh..." before it.
- Watch the level meter: speech should reach the green/yellow area, never the red end.
- Use **M** to hear how Meron says it if you're unsure of a name.
- Sessions of **2 hours at most**, with a short break every 20-30 minutes. **Drink water**, because a
  dry mouth makes clicks.
- Record the same speaker in the same time of day if possible (voices are lower in the morning).

## Time estimate

About **2,800 clips** (2,379 names + 419 amounts). At about 6 s per word that is **5-6 hours** of pure
recording. With retakes and breaks, expect **8-10 hours over 4-5 sessions**. The **300 most common names
take about 1-1.5 hours**, so put them in `data/priority.txt` and record them first.

## Files

```
server.mjs        local web server (127.0.0.1:8890) - restart it after updating the app
lib.mjs           CSV import, path checks, atomic saves, status.json, export
import.mjs        copies CSVs + Meron clips into data/
export.mjs        command-line export with voice effect
public/           the web page (index.html, app.js, dsp.mjs audio processing, timed.mjs timed-mode logic, batch.mjs AI-batch logic, recorder-worklet.js)
data/             items.json, source CSVs, clips/<code>.mp3 (Meron)
recordings/<speaker>/  <code>.wav, status.json, consent.json, timed.json (retake queue), batches.json (AI batches)   <- your originals, back these up
export/<speaker>/      processed copies + manifest.csv
test.mjs          node --test test.mjs
```
