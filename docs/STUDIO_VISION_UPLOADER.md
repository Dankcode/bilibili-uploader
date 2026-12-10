# Studio screen uploader (`uploadMethod: studio`)

A third way for a job to reach YouTube, next to the Data API (`api`) and the
older guided uploader (`pygui`). It drives the **YouTube Studio web page** in a
browser that is already signed in to the channel. PyAutoGUI moves the real
cursor, and every control is found by matching **cropped screenshots
(templates)** you capture once on the upload machine. There is no API call, no
OAuth client and no quota.

> **Risk.** YouTube's Terms of Service restrict automated access to the service.
> If this is detected, the channel is what's at risk, not the run. Use a
> throwaway channel for calibration, keep uploads Private until you trust a
> profile, and prefer the API method whenever quota allows.

## What it will not do

- **Type passwords or get past Google sign-in, 2-step verification or CAPTCHAs.**
  When `signed_out_marker` or `challenge_marker` shows up, the run pauses, the
  job's progress note reads *"Needs you: finish signing in…"*, and the upload
  carries on once you finish in the browser. If nobody does so within
  `YOUTUBE_STUDIO_HUMAN_WAIT_SECONDS`, the run fails cleanly without uploading
  anything.
- **Click blind.** Before each click, the control is matched a second time at
  the same spot. A control that is missing or still moving fails the run by
  name and saves a screenshot to `video-work/studio-runs/<run>/`.
- **Pick a channel.** It publishes to whichever channel the browser is signed
  in to. Capture `channel_badge` so a run refuses to start in the wrong
  account.

## How a run works

| # | Stage | Templates | Notes |
|---|---|---|---|
| 1 | open_studio | `dashboard_ready` (+ gates) | Opens `YOUTUBE_STUDIO_URL` if Studio isn't already on screen |
| 2 | verify_channel | `channel_badge` (required) | Refuses the wrong account before any click |
| 3 | open_upload_dialog | `create_button` → `upload_videos_item` → `select_files_button` | `upload_limit_marker` here defers the job (+6 h) |
| 4 | choose_file | — | macOS ⌘⇧G · Linux Ctrl+L · Windows paste into the file box. **`sent` becomes true here** |
| 5 | details | `details_title_field`, `details_description_field`, `(not_)made_for_kids_radio`, `show_more_button` → `tags_field` | Verifies title/description by reading the focused field back; stops if requested tags cannot be entered. Scrolls to find the audience radio. |
| 6 | advance | `next_button` ×N until `visibility_step_marker` | |
| 7 | visibility | `private_radio` / `unlisted_radio` / `public_radio` | |
| 8 | read_link | `copy_link_button` | Reads the watch URL from the clipboard |
| 9 | optional verification | `upload_complete_marker` | Only with `verifyCompletion: true`; normal runs proceed to Save without waiting for transfer checks or processing |
| 10 | save | `save_button` or `publish_button` → confirmation dialog or `finished_content_marker` | Record Studio acceptance as submitted; keep the browser running for background transfer |

Title and description are cleaned the way Studio requires: no `<` or `>`,
title at most 100 characters, description at most 5,000, and tags at most
500 characters in total.

## How it fits the release layer

- Every Studio upload still gets an **upload receipt**. It reserves 0 units,
  and the Publish page's budget meter is not touched.
- `sent: false` (a sign-in timeout, a missing template, the daily limit before a
  file was chosen) closes the receipt as *Refused*, so a retry starts fresh.
- `sent: true` failures (after the file was chosen) leave the receipt
  *Unconfirmed*. Studio may now hold a draft, and there is no API credential to
  check with, so the retry is blocked until you confirm the upload in
  **Publish ▸ Receipts**: paste the URL, or mark it as never arrived.
- Studio's daily upload limit **defers** the job instead of failing it.
- The method is pinned onto `options.youtube.uploadMethod` when the job is
  queued. Changing `YOUTUBE_UPLOAD_METHOD` later only affects new jobs.

## Setup on the upload machine

### Agent/MCP calibration from still screenshots

The repository includes a [sanitized gallery of real training crops](../skills/youtube-gui-upload/assets/studio-examples/README.md)
and a JSON index alongside it. Linux agents can use these to understand the
controls and capture their own references. Account identity and runtime click
coordinates are excluded; these images are examples, not a portable calibration.

The reusable agent skill is [youtube-gui-upload](../skills/youtube-gui-upload/SKILL.md).
It complements the [app MCP bridge](MCP_AGENT_BRIDGE.md) and a computer-use MCP.
Users can copy or symlink the skill folder into their agent's skill directory.
Neither skill installation nor template capture grants account or OS permissions.

Agents can import a crop from a real MCP screenshot without an interactive
terminal or mouse-position prompts:

```sh
YOUTUBE_STUDIO_TEMPLATE_DIR=config/studio_templates/default \
.venv-gui/bin/python scripts/python/youtube_studio_vision_uploader.py \
  --capture-from /absolute/path/studio.png --template create_button \
  --box X Y WIDTH HEIGHT --logical-size LOGICAL_WIDTH LOGICAL_HEIGHT \
  --confidence 0.94
```

The box and optional `--click X Y` use physical screenshot pixels; the logical
size describes that same screenshot. The crop is saved in the runtime's normal
calibration format. Blank, invalid and non-unique crops are rejected. Window
captures and desktop captures can have different origins: verify the coordinate
mapping before using image matches to click through MCP. Do not train from a
Stage Manager thumbnail or a scaled screenshot preview.

Successful runtime uploads now save `upload-confirmed.png` before the confirmation
dialog closes, and include the path in `STUDIO_RESULT`. This is a single still
image; no continuous screen recorder is started. Agents should display this real
evidence together with the matching video link, not a draft or progress screen.

Calibration completed on 2026-09-28: 19 real references are saved in
`config/studio_templates/default`, including Tags and the optional direct
Visibility tab. All required private-workflow reference groups are present.
Both original clips are confirmed Private: `apc6Uo1mnME` and `YcSLpr6cSQY`.
Evidence: `video-work/gui-uploads/screens/19-two-private-confirmed.png`.

A fresh Bilibili API download of `BV1hP2qBMEij` was validated (H.264,
852 x 480, 255.785 seconds, 20,015,395 bytes) and uploaded through Studio as
https://www.youtube.com/watch?v=sX_2k5Z0aM8. The GUI went directly from Details
to Visibility, selected Private, and saved while checks continued. The content
list then showed Private / Uploaded. Evidence and checksummed receipts are in
`video-work/gui-uploads/bilibili-20260928/` and
`video-work/gui-uploads/screens/21-bilibili-gui-saved.png`.
This proves the agent-assisted GUI workflow; it does not claim a live unattended
PyAutoGUI run. Only still screenshots were used. Templates depend on window
layout; recheck matches after changing window size or browser zoom.

The optional `visibility_tab_button` skips the three Next actions. If absent or
not matched, the runtime retains the Next-button path. Both paths verify the
Visibility screen before setting privacy and saving.

Normal runs return `deliveryStatus: submitted` after Studio accepts Save.
They do not claim processing has completed. Leave Chrome running. Explicit
`verifyCompletion: true` additionally checks transfer/check status and, when
Studio returns to its content list, verifies the exact title and Private/Uploaded
row using OCR. A draft autosave is not a final submission receipt.

### Interactive calibration

1. `pip install -r requirements.txt` (adds `opencv-python`, `numpy`, `mss`).
2. **macOS permissions:** System Settings ▸ Privacy & Security ▸
   **Accessibility** *and* **Screen Recording** for the terminal or app that
   runs the worker. Without Screen Recording, screenshots come back blank and
   nothing matches.
3. Open Chrome with a dedicated profile, sign in to the channel, and open
   `https://studio.youtube.com`. Keep the browser zoom at 100 % and the window
   size and theme you will upload with.
4. Capture templates:
   ```sh
   python3 scripts/python/youtube_studio_vision_uploader.py --calibrate
   # re-capture a few after Studio changes:
   python3 scripts/python/youtube_studio_vision_uploader.py --calibrate --only next_button save_button
   ```
   For each control, bring it on screen, then point at its top-left and
   bottom-right corners (and at the click point, for buttons). Include the
   label text: a bare icon or a plain white box matches too many places. The
   tool warns when a capture is not unique on screen.
5. Check: `python3 scripts/python/youtube_studio_vision_uploader.py --check`
   prints every template's match score for the current screen.
6. **Publish** page ▸ *Studio screen uploader* card shows **Calibrated**.
7. In **Create New Automations**, set *Upload method* to *YouTube Studio
   screen automation* and queue one short Private video first.

Templates depend on the screen, theme, zoom and language. Retina vs 1×
displays are handled, because the capture scale is recorded. A different
language, dark/light theme or browser zoom needs its own template set: point
`YOUTUBE_STUDIO_TEMPLATE_DIR` at another folder.

## Tested on 2026-09-21 against a mock Studio

The uploader was run unmodified against a stand-in Studio page in Chromium on
a Linux X display, driving the real `pyautogui` — real cursor moves, real
clicks, real clipboard, real screenshots — with templates captured from that
screen. This exercises the machinery (matching, scaling, click offsets, the
file-path typing, clipboard read, gates, failure states); it does **not**
prove anything about YouTube's real layout.

| Scenario | Result |
|---|---|
| Private upload, tags, not-made-for-kids | Passed in ~23 s. Title, description, tags, audience, visibility and file path all landed correctly; link read from the clipboard |
| Public + made for kids | Passed; used PUBLISH and the made-for-kids radio |
| Signed out for 12 s at the start | Paused, reported `needs_human`, saved a screenshot, resumed by itself and finished |
| Upload never completes | Failed at `wait_upload` with `sent: true` and a screenshot — the state an operator resolves in Publish ▸ Receipts |
| Title/description with `<>` | Stripped before typing, as Studio requires |

Two problems the run exposed, both now fixed:

1. **One confirmation template was not enough.** A Public upload ends on
   "Video published", not "Video saved as private", so the run failed after
   the video was already published. There is now an optional
   `published_dialog_marker`, either wording is accepted, and calibration
   warns when publishing without it.
2. **A timeout under a minute printed "within 0 min".** It now reports seconds.

Match cost measured on a 1280×900 screen: ~26 ms per template, ~0.6 s for all
24. A Retina screenshot is ~4× the pixels, so budget ~0.1 s per template
there; each poll matches the gates plus the control it is waiting for.

## Recovering by itself

When a run stops on an unexpected screen **before the file is chosen**
(`open_studio`, `open_upload_dialog`, `choose_file`), or finds an upload
dialog left open by an earlier run, the helper closes the browser that shows
Studio (SIGTERM, so no "Leave page?" prompts), opens a fresh window on
`YOUTUBE_STUDIO_URL`, and runs again from the dashboard. Once per run by
default. Anything after the file was sent is never repeated.

- `YOUTUBE_STUDIO_BROWSER_RESET=off` turns this off (the run then waits for a person).
- `YOUTUBE_STUDIO_MAX_BROWSER_RESETS` (default 1).
- `YOUTUBE_STUDIO_BROWSER_LAUNCH`: JSON array with `{url}`, to start the
  browser outside the worker. Needed under systemd: the worker unit uses
  `KillMode=control-group`, so a browser it starts directly is stopped when
  the worker restarts.
- The worker's user must be allowed to signal the browser (same user).
  Otherwise the restart is skipped and the failure goes to the watcher.

## Learning from mistakes

`scripts/python/studio_learning.py`. When a control is not found in time, the
helper reads the screen with OCR (tesseract on Linux: `sudo apt install
tesseract-ocr`; Apple Vision on macOS) and:

1. **Names the situation** from the text: a browser popup (e.g. Firefox's
   "Try private translations"), another site in front (address bar is not
   Studio), a "Leave page?" prompt, an upload dialog left open, a sign-in or
   verification page, the daily limit, an error or offline page.
2. **Applies its fix** with pyautogui: clicks the popup's own Cancel / Not now
   (found by OCR, as a whole button, nearest the popup text), opens Studio in
   a new tab, restarts the browser (before the file is sent only), waits for
   a person, or defers.
3. **Re-learns a control** when nothing else is wrong: finds its label by OCR
   (e.g. "Next", "Upload videos"), crops the button at those coordinates,
   keeps it only if it matches there and nowhere else, and clicks it. Labels
   that appear twice are never guessed. Completion markers, the channel badge,
   gates and text fields are never re-learned.
4. **Remembers** in `video-work/studio-learning/learned.json` (override with
   `YOUTUBE_STUDIO_LEARN_DIR`). Learned buttons are overlaid on the calibrated
   set on every run. A situation whose fix worked is fixed straight away next
   time, at the start of the run; a fix that fails twice more often than it
   works stops being applied and the run asks for a person.

See and undo it in System tools ▸ Run screenshots ▸ *What the uploader
learned*. `YOUTUBE_STUDIO_LEARN=off` turns it off.

## YouTube accounts (System tools ▸ Studio accounts)

`scripts/python/studio_accounts.py`. One Firefox profile per Google account,
in `~/.local/share/videops/studio-accounts/<id>/profile` (override with
`YOUTUBE_STUDIO_ACCOUNTS_DIR`). Studio uploads go to the **active** account.

- **Use this / Switch back:** closes every Firefox of the upload user
  (normal shutdown), opens that account's profile on Studio, waits for the
  dashboard (fixing popups on the way). Refused while an upload holds the
  screen lock. A signed-out account comes back as "sign in now".
- **Add account / Sign in again:** creates the profile (popups, session
  restore and password saving turned off in `user.js`), opens Google
  sign-in there and returns a sign-in link: `/?view=accounts&signin=<id>`.
  The link shows the upload computer's screen live; click the field, type in
  the box below it (sent to xdotool on stdin, never logged), press Enter.
  Input is accepted only while that sign-in is open (20 min,
  `YOUTUBE_STUDIO_SIGNIN_WAIT_SECONDS`). When Studio shows, the run reads the
  channel name under "Your channel" and saves its crop as that account's
  channel check; uploads then use it instead of the calibrated badge.
- Every launch the uploader makes (reopen, new tab, restart) uses the active
  account's profile, so a recovery never lands in another account.
- Hermes: `list_studio_accounts`, `switch_studio_account` and
  `start_studio_signin` (returns `signInUrl`; set `VIDEO_PUBLIC_URL` to the
  app's Tailscale address so it is a full link). Hermes never handles the
  password.
- The web service captures the screen too, so `config/server.env` needs the
  upload desktop's `DISPLAY` (and `XAUTHORITY`) for the web unit as well as the worker.

When a screen is not recognised, its text goes to the step log as "Screen
not recognised: …". The Hermes watcher then asks for a `RULE:` line and saves
it into `learned.json`, so the uploader handles that screen itself next time.

## Screenshots in the app

Every screenshot the helper saves (`missing-*`, `needs-human-*`,
`upload-confirmed`, …) is announced as a `STUDIO_EVENT {"type":"screenshot"}`
line. The pipeline records it as a `studioScreenshot` asset on the upload
step, so the step panel shows the newest one large (live while the run waits
for you, and after a failure) with earlier ones as thumbnails. The failure
`STUDIO_RESULT` also carries `screenshot`. Files stay in
`video-work/studio-runs/<run>/`; delete them in System tools ▸ Run
screenshots.

## Operating rules

- **Don't touch the mouse or keyboard during a run.** Move the pointer into a
  screen corner to abort (PyAutoGUI fail-safe); the job fails as *sent* if a
  file was already chosen.
- Only one Studio upload uses the screen at a time. The worker already runs
  one job at a time, and the helper also holds `video-work/studio-uploader.lock`.
- Re-run `--check` weekly, or after any Studio redesign, so layout drift shows
  up before a batch does.

## Files

- `scripts/python/youtube_studio_vision_uploader.py`: runtime, `--calibrate`, `--check`
- `scripts/python/studio_vision.py`: matching, scaling, text cleaning, payload
- `scripts/python/studio_templates.manifest.json`: template list, roles, hints
- `scripts/python/tests/test_studio_vision.py`: 21 simulated-Studio tests (run by `npm test` when OpenCV is installed)
- `src/lib/youtube/uploadMethod.js`: method registry and calibration status
- `src/lib/video/uploader.js`: `uploadWithStudio` and the result protocol
