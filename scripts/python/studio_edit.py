"""Edit published videos in YouTube Studio by reading the page, not the screen.

For one Studio account (one Firefox profile), this:
  1. takes the Studio desktop lock, so it never runs during an upload;
  2. restarts that profile with Firefox's remote control port on 127.0.0.1;
  3. runs scripts/studio_edit_dom.mjs, which checks the channel, the video and
     the title on the page before typing, saves, then reloads and checks again;
  4. closes that browser and reopens the account Studio uploads use, normally,
     so uploads and sign-ins never run in a remote-controlled browser.

While the remote port is open, pages can tell the browser is automated
(navigator.webdriver is true), which is why it is open only for the edit.

  python3 studio_edit.py run   < {"accountId": "...", "mode": "edit"|"identify", "edits": [...]}

Output: STUDIO_EVENT / EDIT_RESULT / IDENTIFY_RESULT lines, then STUDIO_RESULT.
"""
import json
import os
import re
import shlex
import socket
import subprocess
import sys
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
sys.path.insert(0, str(HERE))

import studio_accounts as sa  # noqa: E402

LOCK_PATH = Path(os.getenv('YOUTUBE_STUDIO_LOCK', 'video-work/studio-uploader.lock'))
DOM_SCRIPT = REPO / 'scripts' / 'studio_edit_dom.mjs'
NODE = os.getenv('NODE_BIN', 'node')
EXTRA_ARGS = shlex.split(os.getenv('STUDIO_FIREFOX_EXTRA_ARGS', ''))
RELAUNCH = os.getenv('STUDIO_EDIT_RELAUNCH', '1') != '0'
START_WAIT = float(os.getenv('STUDIO_EDIT_START_SECONDS', '60'))
PER_EDIT_SECONDS = float(os.getenv('STUDIO_EDIT_SECONDS_PER_VIDEO', '240'))
SHOT_DIR = Path(os.getenv('STUDIO_EDIT_SHOT_DIR', 'video-work/studio-runs/edits'))
LISTENING = re.compile(r'WebDriver BiDi listening on (ws://\S+)')


class Busy(Exception):
    pass


def emit(tag, payload):
    print(f'{tag} {json.dumps(payload, ensure_ascii=False)}', flush=True)


def acquire_lock():
    """Same lock file and pid format as the Studio uploader."""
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
            except OSError:
                pass
            raise Busy('An upload or account change is using the Studio browser; the edit waits for it')
    raise Busy('Could not take the Studio desktop lock')


def release_lock():
    try:
        if LOCK_PATH.read_text().strip() == str(os.getpid()):
            LOCK_PATH.unlink()
    except OSError:
        pass


def firefox_bin():
    return os.getenv('STUDIO_FIREFOX_BIN') or sa.firefox()


def free_port():
    with socket.socket() as probe:
        probe.bind(('127.0.0.1', 0))
        return probe.getsockname()[1]


def launch_remote(account_id, account):
    """Open this account's profile with the remote port, and return the endpoint it prints."""
    browser = firefox_bin()
    if not browser:
        raise RuntimeError('Firefox is not installed on the upload computer')
    log = sa.ACCOUNTS_DIR / account_id / 'remote-control.log'
    log.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with open(log, 'w', encoding='utf-8') as handle:
        child = subprocess.Popen([browser, '--profile', account['profileDir'], '--new-instance', '--remote-debugging-port', str(free_port()),
                                  *EXTRA_ARGS, sa.STUDIO_URL],
                                 stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=handle, close_fds=True, start_new_session=True)
    # Reap it the moment it exits: an unreaped Firefox stays in /proc, and
    # close_browsers() would wait its full timeout for a process already gone.
    threading.Thread(target=child.wait, daemon=True).start()
    deadline = time.time() + START_WAIT
    while time.time() < deadline:
        match = LISTENING.search(log.read_text(encoding='utf-8', errors='replace'))
        if match:
            return f'{match.group(1).rstrip("/")}/session'
        time.sleep(0.3)
    raise RuntimeError('Firefox did not open its remote control port; is another copy of this profile still running?')


def run_dom(payload, endpoint):
    """Run the page editor; forward its lines and collect its results."""
    child = subprocess.Popen([NODE, str(DOM_SCRIPT)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                             text=True, cwd=str(REPO))
    timer = threading.Timer(120 + PER_EDIT_SECONDS * max(1, len(payload.get('edits') or [])), child.kill)
    timer.start()
    child.stdin.write(json.dumps({**payload, 'endpoint': endpoint, 'studioUrl': sa.STUDIO_URL, 'shotDir': str(SHOT_DIR)}))
    child.stdin.close()
    results, identity, fatal = [], None, ''
    try:
        for line in child.stdout:
            tag, _, body = line.strip().partition(' ')
            if tag not in ('EDIT_EVENT', 'EDIT_RESULT', 'IDENTIFY_RESULT', 'EDIT_FATAL'):
                continue
            try:
                data = json.loads(body)
            except ValueError:
                continue
            if tag == 'EDIT_EVENT':
                emit('STUDIO_EVENT', {'type': 'progress', 'stage': 'edit_description', **data})
            elif tag == 'EDIT_RESULT':
                results.append(data)
                emit(tag, data)
            elif tag == 'IDENTIFY_RESULT':
                identity = data
            else:
                fatal = data.get('error', 'The page editor stopped')
        child.wait()
    finally:
        timer.cancel()
    if child.returncode and not results and not identity:
        fatal = fatal or (child.stderr.read().strip().splitlines() or ['The page editor stopped'])[-1]
    return results, identity, fatal


def remember_channel(account_id, channel_id, channel_name):
    """What Studio showed is the truth about this profile: keep it for choosing accounts next time."""
    data = sa.load()
    account = data['accounts'].get(account_id)
    if not account or not channel_id:
        return
    account['channelId'] = channel_id
    if channel_name:
        account['channelName'] = channel_name
    account['channelCheckedAt'] = datetime.now(timezone.utc).isoformat()
    sa.save(data)


def cmd_run(payload):
    account_id = str(payload.get('accountId') or '')
    data = sa.load()
    account = data['accounts'].get(account_id)
    if not account or not account.get('profileDir'):
        emit('STUDIO_RESULT', {'ok': False, 'code': 'NO_ACCOUNT', 'error': f'No Studio account {account_id!r} on this computer'})
        return 2
    if account.get('status') != 'ready':
        emit('STUDIO_RESULT', {'ok': False, 'code': 'NOT_SIGNED_IN', 'error': f'{account.get("label", account_id)} is not signed in; sign it in from Studio accounts first'})
        return 2
    try:
        acquire_lock()
    except Busy as error:
        emit('STUDIO_RESULT', {'ok': False, 'code': 'BUSY', 'error': str(error)})
        return 3
    results, identity, fatal = [], None, ''
    try:
        emit('STUDIO_EVENT', {'type': 'progress', 'stage': 'edit_description', 'note': f'Opening {account.get("label", account_id)} with page control'})
        sa.close_browsers()
        endpoint = launch_remote(account_id, account)
        results, identity, fatal = run_dom({'mode': payload.get('mode', 'edit'), 'edits': payload.get('edits') or []}, endpoint)
        seen = identity if identity and identity.get('ok') else next((item.get('identity') for item in results if item.get('identity')), None)
        if seen:
            remember_channel(account_id, seen.get('channelId'), seen.get('channelName'))
    except Exception as error:  # noqa: BLE001 — report, never hang the app
        fatal = f'{type(error).__name__}: {error}'
    finally:
        try:
            sa.close_browsers()
            active = sa.active_account()
            if RELAUNCH and active:
                sa.launch(active, sa.STUDIO_URL)
        except Exception as error:  # noqa: BLE001 — the edit result still stands
            emit('STUDIO_EVENT', {'type': 'progress', 'stage': 'edit_description', 'note': f'Could not reopen the upload browser: {error}'})
        finally:
            release_lock()
    emit('STUDIO_RESULT', {'ok': not fatal, 'error': fatal, 'results': results, 'identity': identity})
    return 0 if not fatal else 1


def main(argv=None):
    args = list(sys.argv[1:] if argv is None else argv)
    if args[:1] != ['run']:
        emit('STUDIO_RESULT', {'ok': False, 'error': 'Usage: studio_edit.py run < payload.json'})
        return 2
    try:
        payload = json.loads(sys.stdin.read() or '{}')
    except ValueError:
        emit('STUDIO_RESULT', {'ok': False, 'error': 'Send the edit as JSON on stdin'})
        return 2
    return cmd_run(payload)


if __name__ == '__main__':
    sys.exit(main())
