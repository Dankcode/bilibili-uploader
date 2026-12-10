"""Image-driven YouTube Studio uploader (YOUTUBE_UPLOAD_METHOD=studio).

Uploads through the YouTube Studio web page in a browser that is already
signed in, finding every control by matching cropped screenshots
(templates) and clicking with real OS input via pyautogui. No YouTube Data
API, no OAuth client, no quota.

What it deliberately does NOT do:
  * type passwords or complete Google sign-in, 2-step verification or
    CAPTCHAs. When a gate template is on screen it pauses, reports
    `needs_human`, and waits for a person to finish in the browser.
  * guess. Every click is preceded by a second match at the same spot; a
    control that is not on screen fails the run by name with a screenshot.

Modes
  --payload JSON       upload one video (used by the app)
  --calibrate          capture templates interactively in a terminal
  --check              report which templates are visible right now
  --screen-image PNG   with --check: test against a saved screenshot

Protocol (stdout, one JSON object per line, prefix-tagged):
  STUDIO_EVENT  {"type": "progress"|"needs_human"|"warning", ...}
  STUDIO_RESULT {"ok": true, "videoId": ..., "url": ...}
  STUDIO_RESULT {"ok": false, "stage": ..., "sent": bool, "error": ..., "screenshot": ...}
`sent` becomes true the moment a file path is submitted to the file dialog:
from then on Studio may hold a draft, so the app keeps its upload receipt
open for reconciliation instead of treating the failure as clean.
The final stdout line of a successful run is the watch URL.
"""
import argparse
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import webbrowser
from collections import namedtuple
from datetime import datetime
from pathlib import Path

import cv2
import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import studio_vision as sv  # noqa: E402
import studio_learning as sl  # noqa: E402
import studio_accounts as accounts  # noqa: E402

MANIFEST_PATH = HERE / 'studio_templates.manifest.json'
TEMPLATE_DIR = Path(os.getenv('YOUTUBE_STUDIO_TEMPLATE_DIR', 'config/studio_templates/default'))
STUDIO_URL = os.getenv('YOUTUBE_STUDIO_URL', 'https://studio.youtube.com')
STEP_TIMEOUT = float(os.getenv('YOUTUBE_STUDIO_STEP_TIMEOUT_SECONDS', '45'))
HUMAN_WAIT = float(os.getenv('YOUTUBE_STUDIO_HUMAN_WAIT_SECONDS', '600'))
UPLOAD_WAIT = float(os.getenv('YOUTUBE_STUDIO_UPLOAD_WAIT_MINUTES', '60')) * 60
RUN_DIR = Path(os.getenv('YOUTUBE_STUDIO_RUN_DIR', 'video-work/studio-runs'))
LOCK_PATH = Path(os.getenv('YOUTUBE_STUDIO_LOCK', 'video-work/studio-uploader.lock'))
ZOOM_SCALES = tuple(float(value) for value in os.getenv('YOUTUBE_STUDIO_ZOOM_SCALES', '1.0,0.9,1.1').split(',') if value.strip())
POLL = float(os.getenv('YOUTUBE_STUDIO_POLL_SECONDS', '0.4'))
# Studio pre-fills the title with the file name just after the Details step
# appears; pasting before that finishes can be overwritten.
FIELD_SETTLE = float(os.getenv('YOUTUBE_STUDIO_FIELD_SETTLE_SECONDS', '1.0'))
FIELD_TRIES = 3
Point = namedtuple('Point', 'x y')

EXIT_OK, EXIT_FAILED, EXIT_BAD_INPUT, EXIT_STOPPED = 0, 1, 2, 4


def emit(tag, payload):
    print(f'{tag} {json.dumps(payload, ensure_ascii=False)}', flush=True)


def event(kind, **fields):
    emit('STUDIO_EVENT', {'type': kind, **fields})


class StudioError(Exception):
    def __init__(self, stage, message, sent=False, code=EXIT_FAILED, deferrable=False, situation=None):
        super().__init__(message)
        self.situation = situation
        self.stage = stage
        self.sent = sent
        self.code = code
        self.deferrable = deferrable


# --------------------------------------------------------------------------- desktop

# GTK/portal file chooser opened by Firefox or Chrome for <input type=file>.
FILE_DIALOG_TITLE = r'^(File Upload|Open File|Open Files)\b'


def linux_clipboard_copy(text):
    """Copy with xclip detached from our stdout/stderr and process group."""
    process = subprocess.Popen(['xclip', '-selection', 'clipboard'], stdin=subprocess.PIPE,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                               close_fds=True, start_new_session=True)
    process.communicate(input=str(text or '').encode('utf-8'), timeout=10)


class Desktop:
    """Screen capture + input. Imported lazily so --check on a saved
    screenshot works on a headless machine."""

    def __init__(self):
        import pyautogui
        import pyperclip
        self.pyautogui = pyautogui
        self.pyperclip = pyperclip
        if sys.platform.startswith('linux') and shutil.which('xclip'):
            # xclip stays alive to own the clipboard. Through pyperclip it
            # inherits this process's stdout, so the app reading that pipe never
            # sees it close and the upload step hangs after the script exits.
            pyperclip.set_clipboard('xclip')
            pyperclip.copy = linux_clipboard_copy
        pyautogui.FAILSAFE = True  # slam the mouse into a screen corner to abort
        pyautogui.PAUSE = 0.05
        self.modifier = 'command' if sys.platform == 'darwin' else 'ctrl'
        try:
            import mss
            self._mss = mss.mss()
        except Exception:  # noqa: BLE001 — pyautogui fallback is fine
            self._mss = None

    def logical_size(self):
        size = self.pyautogui.size()
        return (size.width, size.height)

    def screenshot(self):
        if self._mss is not None:
            monitor = self._mss.monitors[1]
            return np.array(self._mss.grab(monitor))[:, :, :3]
        image = self.pyautogui.screenshot()
        return cv2.cvtColor(np.array(image), cv2.COLOR_RGB2BGR)

    def click(self, x, y):
        self.pyautogui.moveTo(x, y, duration=0.25, tween=self.pyautogui.easeInOutQuad)
        self.pyautogui.click()
        time.sleep(0.35)

    def park(self, x, y):
        """Move the pointer without clicking (e.g. off a button whose hover look differs)."""
        self.pyautogui.moveTo(x, y, duration=0.15)
        time.sleep(0.3)

    def wait_file_dialog(self, timeout=30.0):
        """Wait until the browser's native file picker is the focused window.

        Keys sent before it opens land in the browser itself (on Linux,
        Ctrl+L + path navigates the Studio tab to the local file), so the
        caller must not type until this returns True. Only Linux/X11 can
        check; elsewhere fall back to the old fixed delay."""
        if not sys.platform.startswith('linux') or not shutil.which('xdotool'):
            time.sleep(1.5)
            return True
        deadline = time.time() + timeout
        while time.time() < deadline:
            try:
                ids = subprocess.run(['xdotool', 'search', '--name', FILE_DIALOG_TITLE],
                                     capture_output=True, text=True, timeout=5).stdout.split()
                if ids:
                    subprocess.run(['xdotool', 'windowactivate', '--sync', ids[-1]],
                                   capture_output=True, timeout=5)
                    active = subprocess.run(['xdotool', 'getactivewindow', 'getwindowname'],
                                            capture_output=True, text=True, timeout=5).stdout
                    if re.search(FILE_DIALOG_TITLE, active):
                        time.sleep(0.5)
                        return True
            except (OSError, subprocess.SubprocessError):
                pass
            time.sleep(0.5)
        return False

    def paste(self, text, replace=True):
        self.pyperclip.copy(text or '')
        if self.pyperclip.paste() != (text or ''):
            raise RuntimeError('Clipboard did not accept the requested text')
        if replace:
            self.pyautogui.hotkey(self.modifier, 'a')
            time.sleep(0.1)
        self.pyautogui.hotkey(self.modifier, 'v')
        time.sleep(0.3)

    def press(self, key):
        self.pyautogui.press(key)

    def hotkey(self, *keys):
        self.pyautogui.hotkey(*keys)

    def scroll(self, x, y, clicks):
        self.pyautogui.moveTo(x, y, duration=0.15)
        self.pyautogui.scroll(clicks)
        time.sleep(0.4)

    def clipboard(self):
        return self.pyperclip.paste() or ''

    def clear_clipboard(self):
        self.pyperclip.copy('')

    def read_field(self, timeout=1.5):
        """Select-all + copy the focused field. The browser takes clipboard
        ownership asynchronously (slowly under X11/xclip), so poll for the
        copied text instead of reading once after a fixed delay."""
        self.clear_clipboard()
        self.pyautogui.hotkey(self.modifier, 'a')
        self.pyautogui.hotkey(self.modifier, 'c')
        deadline = time.time() + timeout
        value = ''
        while True:
            time.sleep(0.1)
            value = self.clipboard()
            if value or time.time() >= deadline:
                return value.replace('\r\n', '\n')


class Session:
    def __init__(self, desktop, matcher, run_dir):
        self.desktop = desktop
        self.matcher = matcher
        self.run_dir = run_dir
        self.sent = False
        self.stage = 'start'
        self._shot = None
        self._scale = 1.0
        self.last_screenshot = ''
        # main() turns this on: a screen-state failure before the file is sent
        # then restarts the browser and runs again instead of waiting.
        self.allow_reset = False
        self.store = sl.LearningStore() if sl.LEARN_ENABLED else None
        self.pending_situation = None

    # ---- screen

    def grab(self):
        image = self.desktop.screenshot()
        self._shot = image
        self._scale = sv.screen_scale(image, self.desktop.logical_size())
        return sv.to_gray(image), self._scale

    def find(self, name, region=None):
        gray, scale = self.grab()
        return self.matcher.find(name, gray, scale, region=region)

    def save_screenshot(self, label, fresh=False):
        if fresh:
            try:
                self.grab()
            except Exception:  # noqa: BLE001 — fall back to the last frame
                pass
        if self._shot is None:
            try:
                self.grab()
            except Exception:  # noqa: BLE001
                return ''
        self.run_dir.mkdir(parents=True, exist_ok=True)
        path = self.run_dir / f'{label}.png'
        cv2.imwrite(str(path), self._shot)
        self.last_screenshot = str(path)
        # Broadcast it: the app attaches the file to the upload step so it
        # shows in the step panel, live and after a failure.
        event('screenshot', stage=self.stage, label=label, path=str(path), run=self.run_dir.name)
        return str(path)

    def fail(self, message, code=EXIT_FAILED, deferrable=False, situation=None):
        raise StudioError(self.stage, message, sent=self.sent, code=code, deferrable=deferrable, situation=situation)

    # ---- self-learning (studio_learning.py)

    def read_screen(self):
        """OCR of a fresh screenshot, or None when learning is off or no OCR engine."""
        if not self.store or not sl.ocr_available():
            return None
        self.grab()
        return sl.read_screen(self._shot)

    def recover(self, name, proactive=False):
        """Something expected is not on screen. Read the screen, name the
        situation, apply its fix (or re-learn the control from its label) and
        return the match. Remembers what happened. With proactive=True, only
        fixes that are always safe or have worked before are applied, and no
        control is re-learned (the page may still be loading)."""
        for _round in range(3):
            lines = self.read_screen()
            if lines is None:
                return None
            page_top = int(self._shot.shape[0] * sl.PAGE_TOP)
            situation = sl.classify(lines, page_top, extra_rules=self.store.rules())
            if situation:
                self.store.seen(situation, self.stage, name)
                shot = self.save_screenshot(f'situation-{situation["id"]}')
                event('situation', stage=self.stage, situation=situation['id'], fix=situation['fix'],
                      note=f'Screen shows {situation["description"]}', screenshot=shot)
                if self.store.gave_up(situation['id']):
                    self.fail(f'Screen shows {situation["description"]}; the usual fix has not worked lately, so a person '
                              f'needs to look (screenshot: {shot})', situation=situation['id'])
                fix = situation['fix']
                if fix == 'dismiss_popup':
                    box = sl.dismiss_target(lines, situation)
                    if not box:
                        return None
                    self.click_box(box)
                elif fix == 'open_studio_tab':
                    if not open_studio_tab():
                        return None
                    time.sleep(3)
                elif fix == 'restart_browser':
                    if self.sent or not self.allow_reset or (proactive and self.store.trusted_fix(situation['id']) != fix and situation['id'] not in ('leave_page_prompt', 'upload_dialog_open')):
                        return None
                    self.pending_situation = situation['id']
                    self.fail(f'Screen shows {situation["description"]} (screenshot: {shot})', situation=situation['id'])
                elif fix == 'wait_for_human':
                    return self.wait_for_human(situation['id'], name,
                                               message=f'The screen shows {situation["description"]}. Deal with it in the browser; the upload continues by itself.')
                elif fix == 'defer':
                    self.fail(f'Screen shows {situation["description"]}', code=EXIT_STOPPED, deferrable=not self.sent,
                              situation=situation['id'])
                match = self.find_settled(name, wait=10)
                self.store.outcome(situation['id'], bool(match) or name is None)
                if match:
                    event('learned', stage=self.stage, note=f'Fixed {situation["description"]} by {fix.replace("_", " ")}')
                    return match
                continue  # another situation may be underneath
            if proactive:
                return None
            match, detail = sl.learn_template(name, self._shot, self.matcher, self.desktop.logical_size(), self.store, lines=lines)
            if match:
                event('learned', stage=self.stage, template=name,
                      note=f'"{name}" looked different; {detail}. Saved for next time.')
            else:
                self.store.note('learn_failed', template=name, stage=self.stage, reason=detail)
                # Nobody knows this screen: keep its text for Hermes, who can
                # answer with a rule so the next time costs no call.
                shot = self.save_screenshot('unknown-screen')
                key, text = self.store.unknown(lines, self.stage, name, shot)
                event('unknown_screen', stage=self.stage, key=key, target=name, screenshot=shot,
                      note='Screen not recognised. Text on it: ' + ' | '.join(line.strip() for line in text.splitlines() if line.strip())[:600])
            return match
        return None

    def find_settled(self, name, wait=10):
        deadline = time.time() + wait
        while time.time() < deadline:
            match = self.find(name) if name else None
            if match:
                return match
            time.sleep(POLL * 2)
        return None

    def click_box(self, box):
        """Click the centre of a box given in physical screenshot pixels."""
        scale = self._scale or 1.0
        x = int(round((box[0] + box[2] / 2) / scale))
        y = int(round((box[1] + box[3] / 2) / scale))
        self.desktop.click(x, y)

    # ---- gates

    def check_gates(self, gray, scale):
        for gate in ('signed_out_marker', 'challenge_marker'):
            if self.matcher.find(gate, gray, scale):
                return gate
        if not self.sent and self.matcher.find('upload_limit_marker', gray, scale):
            self.fail('YouTube Studio reports the daily upload limit is reached', code=EXIT_STOPPED, deferrable=True)
        return None

    def wait_for_human(self, gate, target, message=None):
        self.save_screenshot(f'needs-human-{self.stage}')
        event('needs_human', stage=self.stage, gate=gate,
              message=message or 'Finish signing in or verifying in the browser window. The upload continues by itself afterwards.')
        deadline = time.time() + HUMAN_WAIT
        while time.time() < deadline:
            time.sleep(min(2.0, POLL * 5))
            gray, scale = self.grab()
            if self.check_gates(gray, scale):
                continue
            match = self.matcher.find(target, gray, scale) if target else None
            if match or not target:
                event('progress', stage=self.stage, note='Resumed after sign-in')
                return match
        self.fail(f'Nobody completed {gate.replace("_", " ")} within {int(HUMAN_WAIT)} s')

    def wait_for(self, name, timeout=STEP_TIMEOUT, required=True):
        deadline = time.time() + timeout
        while True:
            gray, scale = self.grab()
            gate = self.check_gates(gray, scale)
            if gate:
                match = self.wait_for_human(gate, name)
                if match:
                    return match
                deadline = time.time() + timeout
                continue
            match = self.matcher.find(name, gray, scale)
            if match:
                return match
            if time.time() >= deadline:
                recovered = self.recover(name)
                if recovered:
                    return recovered
                if not required:
                    return None
                shot = self.save_screenshot(f'missing-{name}')
                self.fail(f'"{name}" was not found on screen within {int(timeout)} s (screenshot: {shot})')
            time.sleep(POLL)

    def wait_for_any(self, names, timeout=STEP_TIMEOUT):
        """First of several templates to appear. Studio words the same moment
        differently depending on the path taken (SAVE vs PUBLISH), and a run
        must not fail because it was watching for the other wording."""
        candidates = [name for name in names if self.matcher.has(name)]
        if not candidates:
            self.fail(f'None of these templates are calibrated: {", ".join(names)}')
        deadline = time.time() + timeout
        while True:
            gray, scale = self.grab()
            gate = self.check_gates(gray, scale)
            if gate:
                self.wait_for_human(gate, None)
                deadline = time.time() + timeout
                continue
            for name in candidates:
                if name == 'finished_content_marker' and self.matcher.find('visibility_step_marker', gray, scale):
                    continue  # The list can also be visible behind the upload modal.
                match = self.matcher.find(name, gray, scale)
                if match:
                    return match
            if time.time() >= deadline:
                recovered = self.recover(candidates[0])
                if recovered:
                    return recovered
                shot = self.save_screenshot(f'missing-{candidates[0]}')
                self.fail(f'None of {", ".join(candidates)} appeared within {int(timeout)} s (screenshot: {shot})')
            time.sleep(POLL)

    def click(self, name, timeout=STEP_TIMEOUT):
        match = self.wait_for(name, timeout)
        # Image analogue of an elementFromPoint check: the control must still
        # be at the same place a moment later, i.e. not mid-animation.
        time.sleep(0.15)
        again = self.find(name, region=sv.region_around(match))
        if not sv.same_spot(match, again):
            time.sleep(0.6)
            match = self.wait_for(name, timeout)
            again = self.find(name, region=sv.region_around(match))
            if not sv.same_spot(match, again):
                shot = self.save_screenshot(f'moving-{name}')
                self.fail(f'"{name}" kept moving; refusing to click blind (screenshot: {shot})')
        self.desktop.click(match.click_x, match.click_y)
        return match

    def find_with_scroll(self, name, anchor, attempts=6):
        match = self.find(name)
        tries = 0
        while not match and tries < attempts:
            self.desktop.scroll(anchor[0], anchor[1], -5)
            match = self.find(name)
            tries += 1
        return match


# --------------------------------------------------------------------------- upload flow

def choose_file(desktop, video_path):
    if sys.platform == 'darwin':
        desktop.hotkey('command', 'shift', 'g')
        time.sleep(0.8)
        desktop.paste(video_path, replace=False)
        desktop.press('enter')
        time.sleep(0.8)
        desktop.press('enter')
    elif sys.platform.startswith('win'):
        desktop.paste(video_path, replace=False)
        desktop.press('enter')
    else:
        desktop.hotkey('ctrl', 'l')
        time.sleep(0.3)
        desktop.paste(video_path, replace=False)
        desktop.press('enter')


def fill_verified(session, name, text):
    time.sleep(FIELD_SETTLE)
    read = ''
    for _ in range(FIELD_TRIES):
        # Re-click every try: focus can be lost to Studio's own re-render.
        session.click(name)
        session.desktop.paste(text)
        read = session.desktop.read_field()
        if sv.same_field_text(text, read):
            return
        time.sleep(0.5)
    # A fresh frame shows what the field holds now, not before the paste.
    shot = session.save_screenshot(f'unverified-{name}', fresh=True)
    note = sv.describe_field_difference(text, read)
    event('warning', message=f'{name} read-back mismatch: {note}')
    session.fail(f'The browser field {name} does not match the requested metadata ({note}) (screenshot: {shot})')


def verify_saved_content(session, payload):
    screenshot = session.save_screenshot('saved-content')
    try:
        result = subprocess.run(
            ['swift', '-module-cache-path', str(Path(tempfile.gettempdir()) / 'bilibili-studio-swift-cache'),
             str(HERE / 'studio_ocr.swift'), screenshot],
            capture_output=True, text=True, check=True, timeout=60,
        )
        verified = sv.verified_content_row(json.loads(result.stdout), payload['title'], payload['privacyStatus'])
    except (OSError, subprocess.SubprocessError, ValueError):
        verified = False
    if not verified:
        session.fail(f'Studio returned to the content list, but the exact saved row could not be verified. '
                     f'Reconcile this upload before retrying (screenshot: {screenshot})')


# xdotool --name regex for the signed-in Studio tab's window title, e.g.
# "Channel dashboard - YouTube Studio — Mozilla Firefox" or, while loading,
# "YouTube Creator Studio — Mozilla Firefox". A Chrome tab showing only the
# URL ("studio.youtube.com - Google Chrome") is deliberately not matched.
STUDIO_WINDOW_NAME = os.getenv('YOUTUBE_STUDIO_WINDOW_NAME', 'YouTube( Creator)? Studio')
DASHBOARD_WAIT = float(os.getenv('YOUTUBE_STUDIO_DASHBOARD_WAIT_SECONDS', '150'))


# Browsers whose command line hands a URL to the already-running, signed-in
# instance instead of starting a new profile.
BROWSER_COMMANDS = (
    ('firefox', ('firefox',), ('--new-tab',)),
    ('chrom', ('google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'), ()),
)


def studio_browser_command(window):
    """The command that opens STUDIO_URL in the browser owning `window`, or None."""
    pid = subprocess.run(['xdotool', 'getwindowpid', window], capture_output=True, text=True, timeout=10).stdout.strip()
    try:
        exe = os.path.basename(os.readlink(f'/proc/{int(pid)}/exe')).lower()
    except (OSError, ValueError):
        return None
    for marker, names, flags in BROWSER_COMMANDS:
        if marker in exe:
            for name in names:
                path = shutil.which(name)
                if path:
                    return accounts.profile_argv(path, STUDIO_URL) if accounts.active_account() else [path, *flags, STUDIO_URL]
    return None


def open_in_studio_window(desktop, settle=1.0):
    """Linux/X11: raise the window already showing YouTube Studio and open the
    dashboard in a new tab of that same (signed-in) browser.

    It never types into the browser. An earlier version pressed Ctrl+L and
    typed the URL; when Ctrl+L did not land in the address bar (a dialog had
    focus) the URL went into whatever field was focused, e.g. the Title of a
    half-finished upload, and Return then raised a "Leave page?" prompt that
    hid the dashboard. Returns False when there is no such window, no
    xdotool or no known browser, so the caller can fall back to the default
    browser."""
    if not sys.platform.startswith('linux') or not shutil.which('xdotool'):
        return False
    try:
        ids = subprocess.run(['xdotool', 'search', '--onlyvisible', '--name', STUDIO_WINDOW_NAME],
                             capture_output=True, text=True, timeout=10).stdout.split()
        if not ids:
            return False
        window = ids[-1]
        command = studio_browser_command(window)
        if not command:
            return False
        subprocess.run(['xdotool', 'windowactivate', '--sync', window], capture_output=True, timeout=30)
        subprocess.run(command, capture_output=True, timeout=30)
        time.sleep(settle)
        event('progress', stage='open_studio', percent=6, note='Opened the Studio dashboard in the signed-in browser window')
        return True
    except (OSError, subprocess.SubprocessError):
        return False


# Templates that are only on screen while an upload dialog is open.
UPLOAD_DIALOG_MARKERS = ('details_title_field', 'next_button', 'visibility_step_marker', 'upload_complete_marker')


def upload_dialog_open(session):
    gray, scale = session.grab()
    return next((name for name in UPLOAD_DIALOG_MARKERS
                 if session.matcher.has(name) and session.matcher.find(name, gray, scale)), None)


BROWSER_RESET = os.getenv('YOUTUBE_STUDIO_BROWSER_RESET', 'restart').strip().lower()
MAX_BROWSER_RESETS = int(os.getenv('YOUTUBE_STUDIO_MAX_BROWSER_RESETS', '1'))
# Failures that only mean "the screen is not in the state we expected" and
# happen before the file is chosen, so running again cannot post twice.
RECOVERABLE_STAGES = {'open_studio', 'open_upload_dialog', 'choose_file'}
BROWSER_EXECUTABLES = {'firefox': ('firefox',), 'chrom': ('google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser')}


def _browser_window():
    """(window id, pid, launch path) of the browser showing Studio, else of any Firefox/Chrome window."""
    for args in (['--name', STUDIO_WINDOW_NAME], ['--class', 'firefox|chrom']):
        ids = subprocess.run(['xdotool', 'search', '--onlyvisible', *args], capture_output=True, text=True, timeout=10).stdout.split()
        for window in reversed(ids):
            pid = subprocess.run(['xdotool', 'getwindowpid', window], capture_output=True, text=True, timeout=10).stdout.strip()
            try:
                exe = os.path.basename(os.readlink(f'/proc/{int(pid)}/exe')).lower()
            except (OSError, ValueError):
                continue
            for marker, names in BROWSER_EXECUTABLES.items():
                path = next((shutil.which(name) for name in names if shutil.which(name)), None)
                if marker in exe and path:
                    return window, int(pid), path
    return None


def _pid_alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def reset_browser(session):
    """Close the browser that shows Studio (every tab, so no stale dialog or
    "Leave page?" prompt survives) and open a fresh window on STUDIO_URL.

    SIGTERM lets the browser shut down normally, which skips the per-tab
    leave-page prompts. Set YOUTUBE_STUDIO_BROWSER_RESET=off to never do this,
    and YOUTUBE_STUDIO_BROWSER_LAUNCH to a JSON array (with "{url}") when the
    browser has to start outside this process, e.g. through systemd-run."""
    if BROWSER_RESET == 'off' or not sys.platform.startswith('linux') or not shutil.which('xdotool'):
        return False
    try:
        found = _browser_window()
        if not found:
            return False
        _window, pid, browser = found
        event('recovery', stage=session.stage, action='restart_browser',
              note='Closing the Studio browser window and its tabs, then reopening the dashboard')
        os.kill(pid, signal.SIGTERM)
        deadline = time.time() + 30
        while _pid_alive(pid) and time.time() < deadline:
            time.sleep(0.5)
        if _pid_alive(pid):
            os.kill(pid, signal.SIGKILL)
            time.sleep(2)
        launch = os.getenv('YOUTUBE_STUDIO_BROWSER_LAUNCH', '')
        argv = ([part.replace('{url}', STUDIO_URL) for part in json.loads(launch)] if launch
                else accounts.profile_argv(browser, STUDIO_URL, new_instance=True))
        subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                         close_fds=True, start_new_session=True)
        time.sleep(5)
        return True
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        event('warning', message=f'Could not restart the browser: {error}')
        return False


def open_studio_tab():
    """Open STUDIO_URL in a new tab of the browser on screen (Linux/X11), or
    the default browser. Never types into the page."""
    try:
        found = _browser_window() if sys.platform.startswith('linux') and shutil.which('xdotool') else None
        if found:
            window, _pid, browser = found
            subprocess.run(['xdotool', 'windowactivate', '--sync', window], capture_output=True, timeout=30)
            flags = ['--new-tab'] if 'firefox' in os.path.basename(browser) else []
            argv = accounts.profile_argv(browser, STUDIO_URL) if accounts.active_account() else [browser, *flags, STUDIO_URL]
            subprocess.run(argv, capture_output=True, timeout=30)
            return True
        return webbrowser.open(STUDIO_URL)
    except (OSError, subprocess.SubprocessError):
        return False


def upload_with_recovery(payload, session):
    """upload(), and when it stops on an unexpected screen before the file was
    sent, restart the browser and run again from the dashboard: the point it
    got stuck. Anything after the file was sent is never repeated."""
    resets = 0
    while True:
        session.allow_reset = resets < MAX_BROWSER_RESETS and BROWSER_RESET != 'off'
        try:
            result = upload(payload, session)
            if session.pending_situation and session.store:
                session.store.outcome(session.pending_situation, True)
                event('learned', stage='done', note=f'Restarting the browser fixed {session.pending_situation.replace("_", " ")}; it will be applied at once next time')
            return result
        except StudioError as error:
            if resets and session.pending_situation and session.store:
                session.store.outcome(session.pending_situation, False)
                session.pending_situation = None
            recoverable = (not error.sent and not error.deferrable and error.code == EXIT_FAILED
                           and (error.stage in RECOVERABLE_STAGES or bool(error.situation)))
            if not (recoverable and session.allow_reset and reset_browser(session)):
                if resets:
                    raise StudioError(error.stage, f'{error} (after {resets} browser restart{"s" if resets > 1 else ""})',
                                      sent=error.sent, code=error.code, deferrable=error.deferrable) from error
                raise
            resets += 1
            event('progress', stage=error.stage, percent=5,
                  note=f'Recovered from "{error.stage}" by restarting the browser; running again')
            session.stage = 'start'


def wait_for_dialog_closed(session):
    session.save_screenshot('needs-human-upload-dialog-open')
    event('needs_human', stage=session.stage, gate='upload_dialog_open',
          message='A YouTube Studio upload dialog from an earlier run is still open. Check that video\'s title and '
                  'details, save or close the dialog, and leave the Channel dashboard showing. The upload continues by itself afterwards.')
    deadline = time.time() + HUMAN_WAIT
    while time.time() < deadline:
        time.sleep(min(2.0, POLL * 5))
        if not upload_dialog_open(session):
            event('progress', stage=session.stage, note='Resumed after the old upload dialog was closed')
            return
    session.fail(f'Nobody closed the upload dialog open in Studio within {int(HUMAN_WAIT)} s')


def upload(payload, session):
    desktop, matcher = session.desktop, session.matcher
    video_path = str(Path(payload['videoPath']).expanduser().resolve())
    if not Path(video_path).is_file():
        raise StudioError('input', f'Upload file not found: {video_path}', code=EXIT_BAD_INPUT)

    missing, warnings = sv.plan_requirements(payload, matcher)
    if missing:
        raise StudioError('input', f'Calibrate these templates first: {", ".join(missing)}', code=EXIT_BAD_INPUT)
    if payload.get('verifyCompletion') and matcher.has('finished_content_marker') and not matcher.has('finished_dialog_marker'):
        if sys.platform != 'darwin' or not shutil.which('swift'):
            raise StudioError('input', 'Content-list confirmation requires macOS Swift/Vision. '
                              'Otherwise calibrate finished_dialog_marker.', code=EXIT_BAD_INPUT)
    for warning in warnings:
        event('warning', message=warning)

    session.stage = 'open_studio'
    event('progress', stage=session.stage, percent=5, note='Opening YouTube Studio')
    if upload_dialog_open(session):
        # An upload dialog from an earlier run is still open, over a video that
        # is already on YouTube. The dashboard logo can still match, dimmed,
        # behind it, so check for the dialog first.
        if session.allow_reset:
            shot = session.save_screenshot('upload-dialog-open')
            session.fail(f'An upload dialog from an earlier run was open in Studio (screenshot: {shot})')
        wait_for_dialog_closed(session)
    if not session.find('dashboard_ready'):
        # Known situations (a popup, another site in front, a leftover dialog)
        # are fixed now instead of after the full timeout.
        session.recover('dashboard_ready', proactive=True)
    if not session.find('dashboard_ready'):
        # Prefer the browser that is already signed in and calibrated (the
        # window showing YouTube Studio) over the system default browser,
        # which may be a different, signed-out browser.
        if not open_in_studio_window(desktop):
            webbrowser.open(STUDIO_URL)
        elif not session.wait_for('dashboard_ready', timeout=max(STEP_TIMEOUT, DASHBOARD_WAIT), required=False):
            open_in_studio_window(desktop, settle=2.0)  # once more, slower, before failing
    session.wait_for('dashboard_ready', timeout=max(STEP_TIMEOUT, DASHBOARD_WAIT))

    if matcher.has('channel_badge'):
        session.stage = 'verify_channel'
        if not session.wait_for('channel_badge', timeout=10, required=False):
            shot = session.save_screenshot('wrong-channel')
            session.fail(f'The browser is not signed into the calibrated channel (screenshot: {shot})')

    session.stage = 'open_upload_dialog'
    event('progress', stage=session.stage, percent=10, note='Opening the upload dialog')
    # Create must look idle to match its template: a pointer over it (hover)
    # or keyboard focus on it (e.g. after a menu closed) adds an outline.
    # Clicking the plain dashboard heading closes any menu and clears focus;
    # then park the pointer mid-page.
    session.click('dashboard_ready')
    width, height = desktop.logical_size()
    desktop.park(width // 2, int(height * 0.6))
    session.click('create_button')
    session.click('upload_videos_item')
    session.click('select_files_button')

    session.stage = 'choose_file'
    event('progress', stage=session.stage, percent=15, note='Selecting the file')
    if not desktop.wait_file_dialog(timeout=max(STEP_TIMEOUT, 30)):
        # Nothing has been typed yet, so no file can have been sent.
        shot = session.save_screenshot('file-dialog-not-open')
        session.fail(f'The file picker did not open (screenshot: {shot})')
    session.sent = True
    choose_file(desktop, video_path)
    if not session.wait_for('details_title_field', timeout=max(STEP_TIMEOUT, 90), required=False):
        # A surviving file-picker control does not prove the transfer never
        # started. Preserve uncertainty so the release layer blocks duplicates.
        shot = session.save_screenshot('file-not-accepted')
        session.fail(f'Studio did not accept the file (screenshot: {shot})')

    session.stage = 'details'
    event('progress', stage=session.stage, percent=25, note='Filling title and description')
    title_match = session.wait_for('details_title_field')
    fill_verified(session, 'details_title_field', payload['title'])
    fill_verified(session, 'details_description_field', payload['description'])

    anchor = (title_match.click_x, title_match.click_y + 120)
    audience = 'made_for_kids_radio' if payload['madeForKids'] else 'not_made_for_kids_radio'
    if not session.find_with_scroll(audience, anchor):
        shot = session.save_screenshot(f'missing-{audience}')
        session.fail(f'"{audience}" was not found after scrolling the Details step (screenshot: {shot})')
    session.click(audience)

    if payload['tags'] and matcher.has('show_more_button') and matcher.has('tags_field'):
        if session.find_with_scroll('show_more_button', anchor, attempts=4):
            session.click('show_more_button')
            # Studio added sections (paid promotion, AI use, collaboration,
            # chapters, places, concepts) between "Show more" and Tags, so
            # the field can be ~10 scroll steps further down than it was.
            if session.find_with_scroll('tags_field', anchor, attempts=12):
                session.click('tags_field')
                desktop.paste(','.join(payload['tags']) + ',', replace=False)
            else:
                session.fail('tags_field not found; refusing to save without requested tags')
        else:
            session.fail('show_more_button not found; refusing to save without requested tags')

    session.stage = 'advance'
    event('progress', stage=session.stage, percent=40, note='Moving to Visibility')
    # The direct step tab skips optional elements/checks without waiting for processing.
    if matcher.has('visibility_tab_button') and session.find('visibility_tab_button'):
        session.click('visibility_tab_button')
        session.wait_for('visibility_step_marker', timeout=3, required=False)
    for _ in range(5):
        if session.find('visibility_step_marker'):
            break
        session.click('next_button')
        time.sleep(1.2)
    session.wait_for('visibility_step_marker')

    session.stage = 'visibility'
    session.click(sv.PRIVACY_TEMPLATES[payload['privacyStatus']])

    session.stage = 'read_link'
    desktop.clear_clipboard()
    session.click('copy_link_button')
    time.sleep(0.4)
    link = sv.parse_video_link(desktop.clipboard())
    if not link:
        event('warning', message='Could not read the video link from the clipboard; continuing to save')

    if payload.get('verifyCompletion'):
        session.stage = 'wait_upload'
        event('progress', stage=session.stage, percent=55, note='Waiting for Studio to finish receiving the file')
        started = time.time()
        while True:
            gray, scale = session.grab()
            if matcher.find('upload_complete_marker', gray, scale):
                break
            if time.time() - started > UPLOAD_WAIT:
                shot = session.save_screenshot('upload-not-complete')
                waited = f'{UPLOAD_WAIT / 60:.0f} min' if UPLOAD_WAIT >= 60 else f'{UPLOAD_WAIT:.0f} s'
                session.fail(f'Upload did not complete within {waited} (screenshot: {shot})')
            elapsed = time.time() - started
            event('progress', stage=session.stage, percent=min(85, 55 + int(elapsed / max(1, UPLOAD_WAIT) * 30)),
                  note=f'Uploading… {int(elapsed)} s')
            time.sleep(5)

    session.stage = 'save'
    event('progress', stage=session.stage, percent=90, note='Saving')
    wants_publish = payload['privacyStatus'] != 'private' and matcher.has('publish_button')
    session.click('publish_button' if wants_publish else 'save_button')
    completed = session.wait_for_any(
        (['published_dialog_marker', 'finished_dialog_marker'] if wants_publish else ['finished_dialog_marker', 'published_dialog_marker'])
        + ['finished_content_marker'],
        timeout=max(STEP_TIMEOUT, 60),
    )
    if payload.get('verifyCompletion') and completed.name == 'finished_content_marker':
        verify_saved_content(session, payload)
    # Persist the observed confirmation before closing it. Still image only:
    # there is no screen recorder or continuously retained screenshot stream.
    confirmation = session.save_screenshot('upload-confirmed')
    event('progress', stage='confirmation', percent=95, screenshot=confirmation,
          note='Studio accepted the save; background processing may continue')
    if completed.name != 'finished_content_marker' and matcher.has('close_dialog_button'):
        session.click('close_dialog_button', timeout=10)

    if not link:
        session.stage = 'read_link'
        shot = session.save_screenshot('saved-without-link')
        session.fail(f'The video was saved but its link could not be read. Paste it in Publish ▸ Receipts (screenshot: {shot})')
    event('progress', stage='done', percent=100, note='Saved in Studio')
    return {**link, 'screenshot': confirmation, 'deliveryStatus': 'published' if payload.get('verifyCompletion') else 'submitted'}


# --------------------------------------------------------------------------- lock

def acquire_lock():
    LOCK_PATH.parent.mkdir(parents=True, exist_ok=True)
    for _ in range(2):
        try:
            descriptor = os.open(LOCK_PATH, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            os.write(descriptor, str(os.getpid()).encode())
            os.close(descriptor)
            return
        except FileExistsError:
            try:
                owner = int(LOCK_PATH.read_text().strip() or '0')
                os.kill(owner, 0)
            except (ValueError, ProcessLookupError):
                LOCK_PATH.unlink(missing_ok=True)
                continue
            except PermissionError:
                raise StudioError('lock', 'Another user owns the Studio desktop lock', code=EXIT_BAD_INPUT)
            except OSError as error:
                raise StudioError('lock', f'Cannot verify the Studio desktop lock: {error}', code=EXIT_BAD_INPUT)
            raise StudioError('lock', f'Another Studio upload (pid {owner}) is using the screen', code=EXIT_BAD_INPUT)
    raise StudioError('lock', 'Could not acquire the Studio uploader lock', code=EXIT_BAD_INPUT)


def release_lock():
    try:
        if LOCK_PATH.read_text().strip() == str(os.getpid()):
            LOCK_PATH.unlink()
    except OSError:
        pass


# --------------------------------------------------------------------------- calibrate / check

def calibrate(only=None, confidence=sv.DEFAULT_CONFIDENCE):
    desktop = Desktop()
    manifest = sv.load_manifest(MANIFEST_PATH)
    calibration = sv.load_calibration(TEMPLATE_DIR)
    names = only or list(manifest['templates'].keys())
    print(f'Calibrating into {TEMPLATE_DIR.resolve()}')
    print('For each control: make it visible in the browser, then follow the prompts. Type s + Enter to skip.\n')
    for name in names:
        spec = manifest['templates'].get(name)
        if not spec:
            print(f'Unknown template {name}; skipping')
            continue
        print(f'[{name}] {"REQUIRED" if spec.get("required") else "optional"} — {spec["hint"]}')
        if input('  Move the mouse to the TOP-LEFT of the area, then Enter: ').strip().lower() == 's':
            continue
        top_left = desktop.pyautogui.position()
        input('  Move the mouse to the BOTTOM-RIGHT of the area, then Enter: ')
        bottom_right = desktop.pyautogui.position()
        if spec['role'] == 'click':
            input('  Move the mouse to the exact point to CLICK, then Enter: ')
            click_point = desktop.pyautogui.position()
        else:
            click_point = Point((top_left.x + bottom_right.x) / 2, (top_left.y + bottom_right.y) / 2)
        # Move the pointer off the control so hover styling is not captured.
        desktop.pyautogui.moveTo(5, desktop.logical_size()[1] - 5, duration=0.1)
        time.sleep(0.4)
        shot = desktop.screenshot()
        scale = sv.screen_scale(shot, desktop.logical_size())
        left, top = int(min(top_left.x, bottom_right.x) * scale), int(min(top_left.y, bottom_right.y) * scale)
        right, bottom = int(max(top_left.x, bottom_right.x) * scale), int(max(top_left.y, bottom_right.y) * scale)
        if right - left < 12 or bottom - top < 12:
            print('  Area too small; skipped. Capture at least a whole button with its label.')
            continue
        crop = shot[top:bottom, left:right]
        center = ((left + right) / 2 / scale, (top + bottom) / 2 / scale)
        offset = (click_point.x - center[0], click_point.y - center[1])
        TEMPLATE_DIR.mkdir(parents=True, exist_ok=True)
        cv2.imwrite(str(TEMPLATE_DIR / f'{name}.png'), crop)
        calibration['templates'][name] = sv.make_record(name, crop.shape, scale, offset, desktop.logical_size(), confidence)
        matcher = sv.TemplateMatcher(TEMPLATE_DIR, calibration, extra_scales=(1.0,))
        rival = matcher.uniqueness(name, sv.to_gray(shot), scale, (left, top, right - left, bottom - top))
        sv.save_calibration(TEMPLATE_DIR, calibration)
        note = f'  WARNING: something else on screen looks {rival:.2f} similar — capture a larger, more distinctive area.' if rival >= confidence - 0.03 else ''
        print(f'  Saved {name}.png ({right - left}×{bottom - top}px at {scale:.2f}x).{note}\n')
    status = sv.calibration_status(manifest, calibration, TEMPLATE_DIR)
    print(json.dumps(status, indent=2))


def check(screen_image=None, logical_width=None):
    manifest = sv.load_manifest(MANIFEST_PATH)
    calibration = sv.load_calibration(TEMPLATE_DIR)
    matcher = sv.TemplateMatcher(TEMPLATE_DIR, calibration, extra_scales=ZOOM_SCALES)
    if screen_image:
        image = cv2.imread(screen_image, cv2.IMREAD_COLOR)
        if image is None:
            raise SystemExit(f'Cannot read {screen_image}')
        logical = (logical_width or image.shape[1], 0)
    else:
        desktop = Desktop()
        image = desktop.screenshot()
        logical = desktop.logical_size()
    gray, scale = sv.to_gray(image), sv.screen_scale(image, logical)
    report = {'scale': scale, 'status': sv.calibration_status(manifest, calibration, TEMPLATE_DIR), 'visible': {}}
    for name in manifest['templates']:
        if not matcher.has(name):
            continue
        match = matcher.find(name, gray, scale, confidence=0.0)
        threshold = matcher.record(name).get('confidence', sv.DEFAULT_CONFIDENCE)
        report['visible'][name] = {
            'score': round(match.score, 3) if match else None,
            'visible': bool(match and match.score >= threshold),
            'click': [match.click_x, match.click_y] if match else None,
        }
    print(json.dumps(report, indent=2))


# --------------------------------------------------------------------------- main

def main():
    parser = argparse.ArgumentParser(description='Image-driven YouTube Studio uploader.')
    parser.add_argument('--payload', help='JSON: videoPath, title, description, tags, privacyStatus, madeForKids')
    parser.add_argument('--calibrate', action='store_true')
    parser.add_argument('--only', nargs='*', help='With --calibrate: template names to (re)capture')
    parser.add_argument('--confidence', type=float, default=sv.DEFAULT_CONFIDENCE)
    parser.add_argument('--check', action='store_true')
    parser.add_argument('--screen-image')
    parser.add_argument('--logical-width', type=int)
    parser.add_argument('--capture-from', help='Train one crop from a saved MCP screenshot, without desktop access')
    parser.add_argument('--template', help='Manifest template name for --capture-from')
    parser.add_argument('--box', type=int, nargs=4, metavar=('X', 'Y', 'W', 'H'), help='Physical screenshot pixels')
    parser.add_argument('--logical-size', type=int, nargs=2, metavar=('W', 'H'))
    parser.add_argument('--click', type=int, nargs=2, metavar=('X', 'Y'), help='Physical screenshot click point; defaults to crop center')
    args = parser.parse_args()

    if args.capture_from:
        if not args.template or not args.box or not args.logical_size:
            parser.error('--capture-from requires --template, --box and --logical-size')
        record = sv.capture_from_image(TEMPLATE_DIR, sv.load_manifest(MANIFEST_PATH),
            args.template, cv2.imread(args.capture_from, cv2.IMREAD_COLOR),
            args.box, args.logical_size, args.click, args.confidence)
        print(json.dumps({'template': args.template, 'record': record}))
        return EXIT_OK

    if args.calibrate:
        calibrate(args.only, args.confidence)
        return EXIT_OK
    if args.check:
        check(args.screen_image, args.logical_width)
        return EXIT_OK
    if not args.payload:
        parser.error('--payload, --calibrate or --check is required')

    run_dir = RUN_DIR / datetime.now().strftime('%Y%m%d-%H%M%S')
    session = None
    try:
        payload = sv.parse_payload(args.payload)
        manifest = sv.load_manifest(MANIFEST_PATH)
        calibration = sv.load_calibration(TEMPLATE_DIR)
        status = sv.calibration_status(manifest, calibration, TEMPLATE_DIR)
        if status['missingRequired']:
            raise StudioError('input', 'Studio templates not calibrated: ' + ', '.join(status['missingRequired'])
                              + '. Run: python3 scripts/python/youtube_studio_vision_uploader.py --calibrate', code=EXIT_BAD_INPUT)
        acquire_lock()
        try:
            if sl.LEARN_ENABLED:
                calibration = sl.LearningStore().overlay(calibration)
            calibration, account = accounts.apply_channel_check(calibration)
            if account:
                channel = account.get('channelName', '')
                note = f'Uploading as {account["label"]}' + (f' ({channel})' if channel else '')
                if not account.get('badge'):
                    note += '; no channel check saved for this account'
                event('progress', stage='account', percent=4, account=account['label'], channel=channel, note=note)
            matcher = sv.TemplateMatcher(TEMPLATE_DIR, calibration, extra_scales=ZOOM_SCALES)
            session = Session(Desktop(), matcher, run_dir)
            link = upload_with_recovery(payload, session)
        finally:
            release_lock()
        active = accounts.active_account()
        emit('STUDIO_RESULT', {'ok': True, **link, **({'studioAccount': active['label'], 'studioChannel': active.get('channelName', '')} if active else {})})
        print(link['url'], flush=True)
        return EXIT_OK
    except StudioError as error:
        emit('STUDIO_RESULT', {
            'ok': False, 'stage': error.stage, 'sent': error.sent, 'deferrable': error.deferrable,
            'error': str(error), 'runDir': str(run_dir), 'screenshot': getattr(session, 'last_screenshot', ''),
        })
        return error.code
    except ValueError as error:
        emit('STUDIO_RESULT', {'ok': False, 'stage': 'input', 'sent': False, 'error': str(error)})
        return EXIT_BAD_INPUT
    except Exception as error:  # noqa: BLE001 — includes pyautogui.FailSafeException
        sent = bool(session and session.sent)
        emit('STUDIO_RESULT', {
            'ok': False, 'stage': getattr(session, 'stage', 'start'), 'sent': sent,
            'error': f'{type(error).__name__}: {error}', 'runDir': str(run_dir),
            'screenshot': getattr(session, 'last_screenshot', ''),
        })
        return EXIT_FAILED


if __name__ == '__main__':
    sys.exit(main())
