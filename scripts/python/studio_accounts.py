"""YouTube accounts for the Studio screen uploader: one Firefox profile each.

Each Google account lives in its own Firefox profile on the upload computer,
so switching is "close the browser, open that profile" and accounts never
share cookies, prompts or sign-outs. A registry (accounts.json) records the
accounts, which one is active, and the one before it (for "switch back").

Signing in a new account needs a person: the profile opens on Google's
sign-in page, and the app shows the upload computer's screen live at a link
(studio_remote.py) where the owner clicks and types. Meanwhile the run watches
the screen with the same learning layer as uploads (OCR, situations, learned
controls), records anything it does not recognise for Hermes, and once Studio
shows, reads the channel name and saves its crop as this account's channel
check.

  python3 studio_accounts.py list
  python3 studio_accounts.py switch <account-id>
  python3 studio_accounts.py back
  python3 studio_accounts.py new "<label>"
  python3 studio_accounts.py cancel-signin

Output: STUDIO_EVENT / STUDIO_RESULT lines, like the uploader.
"""
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import quote

import cv2

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import studio_learning as sl  # noqa: E402
import studio_vision as sv  # noqa: E402

ACCOUNTS_DIR = Path(os.getenv('YOUTUBE_STUDIO_ACCOUNTS_DIR', '~/.local/share/videops/studio-accounts')).expanduser()
REGISTRY = ACCOUNTS_DIR / 'accounts.json'
STUDIO_URL = os.getenv('YOUTUBE_STUDIO_URL', 'https://studio.youtube.com')
SIGNIN_URL = os.getenv('YOUTUBE_STUDIO_SIGNIN_URL', f'https://accounts.google.com/AddSession?continue={quote(STUDIO_URL, safe="")}')
SIGNIN_WAIT = float(os.getenv('YOUTUBE_STUDIO_SIGNIN_WAIT_SECONDS', '1200'))
SWITCH_WAIT = float(os.getenv('YOUTUBE_STUDIO_SWITCH_WAIT_SECONDS', '120'))
ID = re.compile(r'^[a-z0-9][a-z0-9-]{1,40}$')

# Written into every new profile: the popups and restore pages that broke
# earlier runs never appear, and Firefox never stores the Google password.
PROFILE_PREFS = {
    'browser.shell.checkDefaultBrowser': False,
    'browser.translations.automaticallyPopup': False,
    'browser.translations.panelShown': True,
    'browser.sessionstore.resume_from_crash': False,
    'browser.startup.page': 1,
    'browser.startup.homepage': STUDIO_URL,
    'browser.aboutwelcome.enabled': False,
    'browser.startup.homepage_override.mstone': 'ignore',
    'datareporting.policy.dataSubmissionPolicyBypassNotification': True,
    'toolkit.telemetry.reportingpolicy.firstRun': False,
    'signon.rememberSignons': False,
    'browser.tabs.warnOnClose': False,
}


def now():
    return datetime.now(timezone.utc)


def emit(tag, payload):
    print(f'{tag} {json.dumps(payload, ensure_ascii=False)}', flush=True)


def event(kind, **fields):
    emit('STUDIO_EVENT', {'type': kind, **fields})


# --------------------------------------------------------------------------- registry

def load():
    try:
        data = json.loads(REGISTRY.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        data = {}
    data.setdefault('accounts', {})
    data.setdefault('active', '')
    data.setdefault('previous', '')
    data.setdefault('signin', None)
    return data


def save(data):
    ACCOUNTS_DIR.mkdir(parents=True, exist_ok=True, mode=0o700)
    temp = REGISTRY.with_suffix('.tmp')
    temp.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding='utf-8')
    os.chmod(temp, 0o600)
    os.replace(temp, REGISTRY)


def public(data):
    """The registry without filesystem paths, for the app."""
    return {
        'active': data['active'], 'previous': data['previous'],
        'signin': data['signin'],
        'accounts': [{key: value for key, value in account.items() if key not in ('profileDir', 'badge')}
                     | {'id': account_id, 'channelCheck': bool(account.get('badge'))}
                     for account_id, account in sorted(data['accounts'].items(), key=lambda item: item[1].get('createdAt', ''))],
    }


def slug(label):
    base = re.sub(r'[^a-z0-9]+', '-', str(label).lower()).strip('-')[:32] or 'account'
    data = load()
    candidate, number = base, 2
    while candidate in data['accounts']:
        candidate, number = f'{base}-{number}', number + 1
    return candidate


def active_account(data=None):
    data = data or load()
    return data['accounts'].get(data['active'])


def signin_open(data=None):
    signin = (data or load()).get('signin')
    return bool(signin) and datetime.fromisoformat(signin['expiresAt']) > now()


# --------------------------------------------------------------------------- browser

def firefox():
    return shutil.which('firefox')


def profile_argv(browser, url, new_instance=False, account=None):
    """How to open `url`. With an active account, always in its own profile:
    a plain `firefox URL` would reach the default profile, a different Google
    account. new_instance starts the profile; otherwise the URL goes to the
    running window of that profile."""
    account = account if account is not None else active_account()
    if not account or 'firefox' not in os.path.basename(browser or ''):
        return [browser, url]
    flags = ['--new-instance'] if new_instance else ['--new-tab']
    return [browser, '--profile', account['profileDir'], *flags, url]


def write_prefs(profile_dir):
    profile_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    lines = [f'user_pref("{key}", {json.dumps(value)});' for key, value in PROFILE_PREFS.items()]
    (profile_dir / 'user.js').write_text('\n'.join(lines) + '\n', encoding='utf-8')


def firefox_pids():
    """Main Firefox processes of this user (any profile)."""
    pids = []
    for entry in Path('/proc').iterdir():
        if not entry.name.isdigit():
            continue
        try:
            exe = os.path.basename(os.readlink(entry / 'exe')).lower()
            cmdline = (entry / 'cmdline').read_bytes().split(b'\0')
        except OSError:
            continue
        if exe.startswith('firefox') and not any(part == b'-contentproc' for part in cmdline):
            pids.append(int(entry.name))
    return pids


def close_browsers(wait=30):
    """SIGTERM every Firefox of this user: a normal shutdown, so no
    per-tab "Leave page?" prompts; then SIGKILL what is left."""
    pids = firefox_pids()
    for pid in pids:
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass
    deadline = time.time() + wait
    while time.time() < deadline and any(Path(f'/proc/{pid}').exists() for pid in pids):
        time.sleep(0.5)
    for pid in pids:
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass
    return len(pids)


def launch(account, url):
    browser = firefox()
    if not browser:
        raise RuntimeError('Firefox is not installed on the upload computer')
    subprocess.Popen(profile_argv(browser, url, new_instance=True, account=account),
                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                     close_fds=True, start_new_session=True)


# --------------------------------------------------------------------------- channel check

def capture_channel_badge(image, lines, account_id):
    """Studio's left column shows "Your channel" with the channel name under
    it. Crop the name as this account's channel check, and return the name."""
    anchor = next((line for line in lines if sl.tokens(line['text']) == ['your', 'channel']), None)
    if not anchor:
        return None, None
    ax, ay, aw, ah = anchor['box']
    below = [line for line in lines if line is not anchor and 0 < line['box'][1] - (ay + ah) < ah * 3
             and abs((line['box'][0] + line['box'][2] / 2) - (ax + aw / 2)) < max(aw, 120)]
    if not below:
        return None, None
    name_line = min(below, key=lambda line: line['box'][1])
    left, top, width, height = name_line['box']
    pad = 6
    crop = image[max(0, top - pad):top + height + pad, max(0, left - pad):left + width + pad]
    if crop.size == 0:
        return name_line['text'].strip(), None
    path = ACCOUNTS_DIR / account_id / 'channel_badge.png'
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    cv2.imwrite(str(path), crop)
    return name_line['text'].strip(), str(path)


def apply_channel_check(calibration, logical_size=None):
    """Use the active account's own channel check instead of the calibrated
    one. With accounts set up but none captured for the active one, drop the
    check (another account's badge would always fail) and say so."""
    data = load()
    account = active_account(data)
    if not data['accounts']:
        return calibration, None
    templates = calibration.setdefault('templates', {})
    if account and account.get('badge') and Path(account['badge']['file']).is_file():
        templates['channel_badge'] = account['badge']
        return calibration, account
    templates.pop('channel_badge', None)
    return calibration, account


# --------------------------------------------------------------------------- flows

def _session(run_name):
    import youtube_studio_vision_uploader as up  # noqa: E402 — needs a display
    calibration = sv.load_calibration(up.TEMPLATE_DIR)
    if sl.LEARN_ENABLED:
        calibration = sl.LearningStore().overlay(calibration)
    matcher = sv.TemplateMatcher(up.TEMPLATE_DIR, calibration, extra_scales=up.ZOOM_SCALES)
    run_dir = up.RUN_DIR / f'{datetime.now().strftime("%Y%m%d-%H%M%S")}-{run_name}'
    return up, up.Session(up.Desktop(), matcher, run_dir)


def dashboard_visible(session, lines=None):
    if session.matcher.has('dashboard_ready') and session.find('dashboard_ready'):
        return True
    lines = lines if lines is not None else session.read_screen()
    page_top = int(session._shot.shape[0] * sl.PAGE_TOP)  # noqa: SLF001
    return bool(lines and sl.find_label(lines, 'Channel dashboard', page_top))


def wait_for_studio(session, timeout, signing_in=False):
    """Poll until Studio's dashboard shows. Popups and other fixable screens
    are fixed on the way; sign-in pages are expected while signing in.
    Screens nobody recognises are recorded for Hermes."""
    deadline = time.time() + timeout
    unknown_noted = set()
    while time.time() < deadline:
        lines = session.read_screen()
        if dashboard_visible(session, lines):
            return lines if lines is not None else session.read_screen()
        if lines:
            page_top = int(session._shot.shape[0] * sl.PAGE_TOP)  # noqa: SLF001
            situation = sl.classify(lines, page_top, extra_rules=session.store.rules() if session.store else ())
            if situation and situation['fix'] == 'dismiss_popup':
                box = sl.dismiss_target(lines, situation)
                if box:
                    session.click_box(box)
                    session.store and session.store.outcome(situation['id'], True)
            elif situation and situation['id'] in ('signed_out', 'verification', 'google_signin'):
                if not signing_in:
                    return None  # the caller asks for a sign-in
            elif situation is None and session.store and not signing_in:
                key = sl.screen_key(lines)
                if key not in unknown_noted:
                    unknown_noted.add(key)
                    session.store.unknown(lines, session.stage, 'dashboard_ready', session.save_screenshot('unknown-screen'))
        time.sleep(2 if signing_in else 1)
    return None


def cmd_list():
    emit('STUDIO_RESULT', {'ok': True, **public(load())})
    return 0


def cmd_switch(account_id, reason='switch'):
    data = load()
    account = data['accounts'].get(account_id)
    if not account:
        emit('STUDIO_RESULT', {'ok': False, 'error': f'No account {account_id!r}'})
        return 2
    up, session = _session(f'switch-{account_id}')
    up.acquire_lock()
    try:
        session.stage = 'switch_account'
        event('progress', stage='switch_account', note=f'Closing the browser and opening {account["label"]}')
        close_browsers()
        launch(account, STUDIO_URL)
        lines = wait_for_studio(session, SWITCH_WAIT)
        if not lines:
            # Signed out (or never signed in): hand over to a sign-in.
            emit('STUDIO_RESULT', {'ok': False, 'needsSignin': True, 'accountId': account_id,
                                   'error': f'{account["label"]} is not signed in; start a sign-in for it'})
            return 1
        data = load()
        if data['active'] != account_id:
            data['previous'] = data['active']
        data['active'] = account_id
        data['accounts'][account_id]['lastUsedAt'] = now().isoformat()
        save(data)
        event('learned', stage='switch_account', note=f'Now using {account["label"]}')
        emit('STUDIO_RESULT', {'ok': True, 'reason': reason, **public(data)})
        return 0
    finally:
        up.release_lock()


def cmd_back():
    data = load()
    if not data['previous'] or data['previous'] not in data['accounts']:
        emit('STUDIO_RESULT', {'ok': False, 'error': 'There is no previous account to switch back to'})
        return 2
    return cmd_switch(data['previous'], reason='back')


def cmd_new(label, account_id=''):
    label = str(label).strip()[:60] or 'YouTube account'
    data = load()
    account_id = account_id if account_id and ID.match(account_id) else slug(label)
    profile = ACCOUNTS_DIR / account_id / 'profile'
    write_prefs(profile)
    account = data['accounts'].setdefault(account_id, {'label': label, 'createdAt': now().isoformat()})
    account.update(profileDir=str(profile), status='signing_in')
    data['signin'] = {'accountId': account_id, 'label': label, 'startedAt': now().isoformat(),
                      'expiresAt': (now() + timedelta(seconds=SIGNIN_WAIT)).isoformat(),
                      'signInPath': f'/?view=accounts&signin={account_id}'}
    save(data)
    up, session = _session(f'signin-{account_id}')
    up.acquire_lock()
    try:
        session.stage = 'sign_in'
        close_browsers()
        launch(account, SIGNIN_URL)
        event('needs_human', stage='sign_in', accountId=account_id, signInPath=data['signin']['signInPath'],
              message=f'Sign in {label} on the upload computer: open the sign-in link, then type your Google email and password there.')
        lines = wait_for_studio(session, SIGNIN_WAIT, signing_in=True)
        data = load()
        if not data.get('signin') or data['signin'].get('accountId') != account_id:
            emit('STUDIO_RESULT', {'ok': False, 'error': 'Sign-in was cancelled'})
            return 1
        data['signin'] = None
        if not lines:
            data['accounts'][account_id]['status'] = 'not_signed_in'
            save(data)
            emit('STUDIO_RESULT', {'ok': False, 'error': f'Nobody finished signing in {label} within {int(SIGNIN_WAIT // 60)} min'})
            return 1
        session.grab()
        name, badge_file = capture_channel_badge(session._shot, lines, account_id)  # noqa: SLF001
        entry = data['accounts'][account_id]
        entry.update(status='ready', signedInAt=now().isoformat(), lastUsedAt=now().isoformat())
        if name:
            entry['channelName'] = name
        if badge_file:
            crop = cv2.imread(badge_file)
            entry['badge'] = {**sv.make_record('channel_badge', crop.shape, session._scale, (0, 0),  # noqa: SLF001
                                               session.desktop.logical_size(), confidence=0.9), 'file': badge_file}
        if data['active'] != account_id:
            data['previous'] = data['active']
        data['active'] = account_id
        save(data)
        event('learned', stage='sign_in', note=f'Signed in {label}{f" ({name})" if name else ""}; '
                                                f'{"channel check saved" if badge_file else "no channel name found, so no channel check"}')
        emit('STUDIO_RESULT', {'ok': True, **public(data)})
        return 0
    finally:
        up.release_lock()


def cmd_cancel_signin():
    data = load()
    signin = data.get('signin')
    data['signin'] = None
    if signin and signin.get('accountId') in data['accounts'] and data['accounts'][signin['accountId']].get('status') == 'signing_in':
        data['accounts'][signin['accountId']]['status'] = 'not_signed_in'
    save(data)
    emit('STUDIO_RESULT', {'ok': True, **public(data)})
    return 0


def main(argv=None):
    args = list(sys.argv[1:] if argv is None else argv)
    command = args[0] if args else 'list'
    try:
        if command == 'list':
            return cmd_list()
        if command == 'switch' and len(args) == 2 and ID.match(args[1]):
            return cmd_switch(args[1])
        if command == 'back':
            return cmd_back()
        if command == 'new' and len(args) >= 2:
            return cmd_new(args[1], args[2] if len(args) > 2 and ID.match(args[2]) else '')
        if command == 'cancel-signin':
            return cmd_cancel_signin()
    except Exception as error:  # noqa: BLE001 — report, never hang the app
        emit('STUDIO_RESULT', {'ok': False, 'error': f'{type(error).__name__}: {error}'})
        return 1
    emit('STUDIO_RESULT', {'ok': False, 'error': 'Usage: list | switch <id> | back | new <label> [id] | cancel-signin'})
    return 2


if __name__ == '__main__':
    sys.exit(main())
