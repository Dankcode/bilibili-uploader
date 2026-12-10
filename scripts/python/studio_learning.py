"""Self-learning for the YouTube Studio screen uploader.

When the uploader cannot find a control or lands on an unexpected screen:

1. **Read the screen.** OCR (tesseract on Linux, Apple Vision on macOS)
   turns the screenshot into text lines with pixel boxes.
2. **Name the mistake.** The text is matched against known situations
   (a "Leave page?" prompt, an upload dialog left open, a sign-in page …).
   Each situation has a fix: restart the browser, wait for a person, defer.
3. **Re-learn a moved or restyled button.** When nothing is wrong except the
   control looks different, its label is found by OCR, the button is cropped
   at those coordinates from the real screenshot, checked to match uniquely,
   and saved as the new template. The click continues with pyautogui.
4. **Remember.** Every mistake, fix and outcome is stored in
   <learn dir>/learned.json. A situation whose fix has worked before is fixed
   straight away next time, without waiting out the timeout; a fix that keeps
   failing stops being applied automatically.

Learned templates live beside the store (never over the calibrated set) and
are overlaid on it at start-up. Delete the learn dir to forget everything.
"""
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unicodedata
from datetime import datetime, timezone
from pathlib import Path

import cv2
import numpy as np

import studio_vision as sv

HERE = Path(__file__).resolve().parent
LEARN_DIR = Path(os.getenv('YOUTUBE_STUDIO_LEARN_DIR', 'video-work/studio-learning'))
LEARN_ENABLED = os.getenv('YOUTUBE_STUDIO_LEARN', 'on').strip().lower() not in ('off', '0', 'false', 'no')
# Browser chrome (tabs, address bar) sits above this fraction of the screen;
# labels there (e.g. the tab title "Channel dashboard - YouTube Studio") are
# not page controls.
PAGE_TOP = float(os.getenv('YOUTUBE_STUDIO_PAGE_TOP', '0.1'))
HISTORY_LIMIT = 300

# Controls that can be re-learned from their visible label. Left out on
# purpose: completion markers and the channel badge (a wrong guess there
# would claim success or skip a safety check), sign-in gates, text fields
# and icon-only buttons.
LEARNABLE = {
    'dashboard_ready': ('Channel dashboard',),
    'create_button': ('Create',),
    'upload_videos_item': ('Upload videos',),
    'select_files_button': ('Select files',),
    'show_more_button': ('Show more',),
    'next_button': ('Next',),
    'private_radio': ('Private',),
    'unlisted_radio': ('Unlisted',),
    'public_radio': ('Public',),
    'not_made_for_kids_radio': ("No, it's not made for kids",),
    'made_for_kids_radio': ("Yes, it's made for kids",),
    'save_button': ('Save',),
    'publish_button': ('Publish',),
    'close_dialog_button': ('Close',),
    'visibility_tab_button': ('Visibility',),
}

# (id, what a person would call it, text pattern, fix). First match wins, so
# the most specific come first. Fixes:
#   dismiss_popup    click the popup's own Cancel / Not now button (by OCR)
#   open_studio_tab  open STUDIO_URL in a new tab of the same browser
#   restart_browser  close the browser and its tabs, reopen Studio, run again
#   wait_for_human   pause until a person has dealt with it
#   defer            stop and let the job wait (daily limit)
SITUATIONS = (
    ('browser_popup', 'a browser popup over the page', r"try private translations|translate this page|save (?:login|password) for|make firefox your default|would you like to save|allow notifications", 'dismiss_popup'),
    ('leave_page_prompt', 'a "Leave page?" prompt', r'confirm that you want to leave|leave page|changes you made may not be saved', 'restart_browser'),
    ('upload_dialog_open', 'an upload dialog left open by an earlier run', r'video elements.{0,80}checks|reuse details', 'restart_browser'),
    ('session_restore', "the browser's restore-session page", r'restore (previous )?session|this is embarrassing|start new session', 'restart_browser'),
    ('studio_error', 'a Studio error page', r'something went wrong|an error occurred|oops', 'restart_browser'),
    ('verification', "a Google \"verify it's you\" check", r"verify it.?s you|confirm it.?s you|not a robot|captcha", 'wait_for_human'),
    ('signed_out', 'a Google sign-in page', r'choose an account|sign in to continue|to continue to youtube|use your google account|enter your password|forgot email\?', 'wait_for_human'),
    ('upload_limit', 'the daily upload limit notice', r'daily upload limit', 'defer'),
    ('offline', 'a no-connection page', r"no internet|you.?re offline|server not found|unable to connect|took too long to respond", 'restart_browser'),
)


def now_iso():
    return datetime.now(timezone.utc).isoformat()


def norm_token(text):
    text = unicodedata.normalize('NFKC', str(text)).lower().replace('’', "'")
    return re.sub(r"[^a-z0-9']", '', text).strip("'")


def tokens(text):
    return [token for token in (norm_token(part) for part in str(text).split()) if token]


# --------------------------------------------------------------------------- OCR

def _tesseract(image):
    """Lines with word boxes, physical px. Upscales small screens: tesseract
    reads UI-sized text much better at ~2x."""
    factor = 2.0 if image.shape[1] < 2500 else 1.0
    work = cv2.resize(image, None, fx=factor, fy=factor, interpolation=cv2.INTER_CUBIC) if factor != 1 else image
    gray = sv.to_gray(work)
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / 'screen.png'
        cv2.imwrite(str(path), gray)
        # psm 11: sparse text — buttons and labels come out as their own lines.
        output = subprocess.run(['tesseract', str(path), 'stdout', '--psm', '11', 'tsv'],
                                capture_output=True, text=True, timeout=60).stdout
    lines = {}
    for row in output.splitlines()[1:]:
        cols = row.split('\t')
        if len(cols) < 12 or cols[0] != '5' or not cols[11].strip():
            continue
        try:
            if float(cols[10]) < 30:
                continue
            left, top, width, height = (int(int(value) / factor) for value in cols[6:10])
        except ValueError:
            continue
        key = tuple(cols[1:5])
        lines.setdefault(key, []).append({'text': cols[11], 'box': (left, top, width, height)})
    return [{'text': ' '.join(word['text'] for word in words), 'words': words, 'box': union(word['box'] for word in words)}
            for words in lines.values()]


def _text_regions(gray, scale):
    """Boxes that look like a word or short phrase: letters joined by a
    horizontal close. Finds labels on filled buttons, where whole-page OCR
    reads nothing (light-on-dark or low-contrast pills)."""
    gradient = cv2.morphologyEx(gray, cv2.MORPH_GRADIENT, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3)))
    _, mask = cv2.threshold(gradient, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
    width = max(3, int(round(5 * scale)))
    joined = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_RECT, (width, 1)))
    boxes = set()
    # Joined letters give words and phrases; the raw mask also gives each
    # button outline on its own when two buttons sit close together.
    for source, min_height in ((joined, 7), (mask, 24)):
        contours, _ = cv2.findContours(source, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        for contour in contours:
            left, top, w, h = cv2.boundingRect(contour)
            if min_height * scale <= h <= 60 * scale and w >= 8 * scale and 0.8 <= w / h <= 40:
                boxes.add((left, top, w, h))
    boxes = list(boxes)
    boxes.sort(key=lambda box: (box[1], box[0]))
    return boxes[:400]


def _region_pass(image):
    """OCR every candidate region in one tesseract call: each region is
    binarized dark-on-white, scaled to one height, and stacked."""
    gray = sv.to_gray(image)
    scale = max(1.0, image.shape[1] / 1920)
    boxes = _text_regions(gray, scale)
    if not boxes:
        return []
    target, gap = 40, 28
    strips, rows, y = [], [], 0
    for left, top, w, h in boxes:
        if h >= 24 * scale:
            # A filled or outlined pill: read inside it, past the rounded
            # border, which otherwise reads as stray letters.
            inset_y, inset_x = int(h * 0.18), int(h * 0.38)
            crop = gray[top + inset_y:top + h - inset_y, left + inset_x:left + w - inset_x]
        else:
            pad = max(2, int(2 * scale))
            crop = gray[max(0, top - pad):top + h + pad, max(0, left - pad):left + w + pad]
        if crop.size == 0 or crop.shape[0] < 4 or crop.shape[1] < 4:
            continue
        factor = target / crop.shape[0]
        crop = cv2.resize(crop, None, fx=factor, fy=factor, interpolation=cv2.INTER_CUBIC)
        _, crop = cv2.threshold(crop, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
        if (crop == 0).mean() > 0.5:
            crop = 255 - crop
        strips.append(crop)
        rows.append((y, y + crop.shape[0], (left, top, w, h)))
        y += crop.shape[0] + gap
    canvas_width = min(6000, max(strip.shape[1] for strip in strips) + 40)
    canvas = 255 * np.ones((y + gap, canvas_width), dtype=np.uint8)
    for strip, (start, _end, _box) in zip(strips, rows):
        part = strip[:, :canvas_width - 40]
        canvas[start + gap // 2:start + gap // 2 + part.shape[0], 20:20 + part.shape[1]] = part
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / 'regions.png'
        cv2.imwrite(str(path), canvas)
        output = subprocess.run(['tesseract', str(path), 'stdout', '--psm', '6', 'tsv'],
                                capture_output=True, text=True, timeout=120).stdout
    texts = {}
    for row in output.splitlines()[1:]:
        cols = row.split('\t')
        if len(cols) < 12 or cols[0] != '5' or not cols[11].strip():
            continue
        try:
            center = int(cols[7]) + int(cols[9]) / 2 - gap // 2
        except ValueError:
            continue
        index = next((i for i, (start, end, _box) in enumerate(rows) if start - 4 <= center <= end + 4), None)
        if index is not None:
            texts.setdefault(index, []).append(cols[11])
    return [{'text': ' '.join(words), 'words': None, 'box': rows[index][2], 'region': True}
            for index, words in sorted(texts.items())]


def _tesseract_all(image):
    return _region_pass(image) + _tesseract(image)


def _apple_vision(image):
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / 'screen.png'
        cv2.imwrite(str(path), image)
        output = subprocess.run(['swift', str(HERE / 'studio_ocr.swift'), str(path)],
                                capture_output=True, text=True, timeout=120).stdout
    height, width = image.shape[:2]
    lines = []
    for row in json.loads(output or '[]'):
        box = (int(row['x'] * width), int(row['y'] * height), int(row['width'] * width), int(row['height'] * height))
        lines.append({'text': row['text'], 'words': None, 'box': box})
    return lines


def ocr_available():
    return bool(shutil.which('tesseract')) or (sys.platform == 'darwin' and bool(shutil.which('swift')))


def read_screen(image):
    """[{text, words|None, box}] or None when no OCR engine is installed."""
    try:
        if shutil.which('tesseract'):
            return _tesseract_all(image)
        if sys.platform == 'darwin' and shutil.which('swift'):
            return _apple_vision(image)
    except (OSError, subprocess.SubprocessError, ValueError):
        return None
    return None


def union(boxes):
    boxes = list(boxes)
    left = min(box[0] for box in boxes)
    top = min(box[1] for box in boxes)
    right = max(box[0] + box[2] for box in boxes)
    bottom = max(box[1] + box[3] for box in boxes)
    return (left, top, right - left, bottom - top)


def screen_text(lines):
    return '\n'.join(line['text'] for line in lines or [])


def find_label(lines, label, page_top_px=0, whole_line=False):
    """Boxes where `label` appears as whole words in the page area. With
    whole_line, only where it is the entire line: a button, not a word in a
    sentence ("Never" in "translations never leave your device")."""
    want = tokens(label)
    hits = []
    for line in lines or []:
        if line['box'][1] < page_top_px:
            continue
        if whole_line and tokens(line['text']) != want:
            continue
        if line['words']:
            words = [(norm_token(word['text']), word) for word in line['words']]
            words = [(token, word) for token, word in words if token]
            for start in range(len(words) - len(want) + 1):
                if [token for token, _ in words[start:start + len(want)]] == want:
                    hits.append(union(word['box'] for _, word in words[start:start + len(want)]))
        elif tokens(line['text']) == want:
            hits.append(line['box'])
    return hits


def distinct(boxes):
    """Drop boxes whose centre lies inside an earlier one (the same control
    read by both OCR passes). Region boxes come first and cover the whole
    button, so they win."""
    kept = []
    for box in boxes:
        cx, cy = box[0] + box[2] / 2, box[1] + box[3] / 2
        if not any(k[0] <= cx <= k[0] + k[2] and k[1] <= cy <= k[1] + k[3] for k in kept):
            kept.append(box)
    return kept


DISMISS_LABELS = ('Cancel', 'Not now', 'No thanks', 'Dismiss', "Don't save", 'Never', 'Block', 'Close')
URL = re.compile(r'\b((?:[a-z0-9-]+\.)+[a-z]{2,})(?:/\S*)?', re.I)
STUDIO_HOSTS = ('studio.youtube.com', 'accounts.google.com', 'youtube.com')


def _plain(text):
    return re.sub(r'\s+', ' ', str(text)).lower().replace('’', "'")


def front_url(lines, page_top_px):
    """The address-bar host, read from the browser chrome above the page."""
    for line in lines or []:
        if line['box'][1] < page_top_px:
            match = URL.search(line['text'])
            if match and not match.group(1).lower().endswith(('.png', '.jpg')):
                return match.group(1).lower(), line['box']
    return None, None


FIXES = ('dismiss_popup', 'open_studio_tab', 'restart_browser', 'wait_for_human', 'defer')


def classify(lines, page_top_px=0, extra_rules=()):
    """The first known situation on screen, or None:
    {id, description, fix, evidence, box}. Built-in situations first, then
    rules Hermes added for screens nobody had seen (`extra_rules`)."""
    text = _plain(screen_text(lines))
    for situation, description, pattern, fix in (*SITUATIONS, *extra_rules):
        match = re.search(pattern, text)
        if match:
            head = match.group(0)[:14]
            line = next((item for item in lines if head in _plain(item['text'])), None)
            return {'id': situation, 'description': description, 'fix': fix, 'evidence': match.group(0)[:120],
                    'box': line['box'] if line else None}
    host, box = front_url(lines, page_top_px)
    if host and not any(host == known or host.endswith(f'.{known}') for known in STUDIO_HOSTS):
        return {'id': 'not_studio', 'description': f'another site in front ({host})', 'fix': 'open_studio_tab',
                'evidence': host, 'box': box}
    return None


def screen_key(lines):
    """Same screen, same key: the words on it without numbers."""
    words = re.sub(r'\d+', '#', _plain(screen_text(lines)))[:2000]
    return hashlib.sha1(words.encode('utf-8')).hexdigest()[:12]


def dismiss_target(lines, situation):
    """The popup's own dismiss button: the label nearest the popup text."""
    anchor = situation.get('box')
    candidates = distinct([box for label in DISMISS_LABELS for box in find_label(lines, label, 0, whole_line=True)])
    if not candidates:
        return None
    if not anchor:
        return candidates[0] if len(candidates) == 1 else None
    ax, ay = anchor[0] + anchor[2] / 2, anchor[1] + anchor[3] / 2
    return min(candidates, key=lambda box: (box[0] + box[2] / 2 - ax) ** 2 + (box[1] + box[3] / 2 - ay) ** 2)


# --------------------------------------------------------------------------- store

class LearningStore:
    def __init__(self, directory=LEARN_DIR):
        self.directory = Path(directory)
        self.path = self.directory / 'learned.json'
        try:
            self.data = json.loads(self.path.read_text(encoding='utf-8'))
        except (OSError, ValueError):
            self.data = {}
        self.data.setdefault('version', 1)
        self.data.setdefault('templates', {})
        self.data.setdefault('situations', {})
        self.data.setdefault('history', [])
        self.data.setdefault('rules', {})
        self.data.setdefault('unknown', {})

    def save(self):
        self.directory.mkdir(parents=True, exist_ok=True)
        temp = self.path.with_suffix('.tmp')
        temp.write_text(json.dumps(self.data, indent=2, ensure_ascii=False), encoding='utf-8')
        os.replace(temp, self.path)

    def note(self, kind, **fields):
        self.data['history'].append({'at': now_iso(), 'kind': kind, **fields})
        self.data['history'] = self.data['history'][-HISTORY_LIMIT:]
        self.save()

    # -- situations
    def seen(self, situation, stage, target):
        entry = self.data['situations'].setdefault(situation['id'], {
            'description': situation['description'], 'fix': situation['fix'], 'seen': 0, 'fixed': 0, 'unfixed': 0,
        })
        entry.update(seen=entry['seen'] + 1, lastAt=now_iso(), lastStage=stage, lastTarget=target,
                     evidence=situation.get('evidence', ''))
        self.note('situation', situation=situation['id'], stage=stage, target=target, evidence=situation.get('evidence', ''))
        return entry

    def outcome(self, situation_id, worked):
        entry = self.data['situations'].get(situation_id)
        if not entry:
            return
        entry['fixed' if worked else 'unfixed'] += 1
        self.note('outcome', situation=situation_id, worked=bool(worked))

    def trusted_fix(self, situation_id):
        """The fix to apply at once: it has worked before and is not failing
        more often than it works."""
        entry = self.data['situations'].get(situation_id) or {}
        if entry.get('fixed', 0) >= 1 and entry.get('unfixed', 0) <= entry.get('fixed', 0):
            return entry.get('fix')
        return None

    def gave_up(self, situation_id):
        entry = self.data['situations'].get(situation_id) or {}
        return entry.get('unfixed', 0) >= 2 and entry.get('unfixed', 0) > entry.get('fixed', 0)

    # -- screens nobody recognised, and the rules Hermes wrote for them
    def unknown(self, lines, stage, target, screenshot=''):
        key = screen_key(lines)
        text = screen_text(lines)[:1500]
        entry = self.data['unknown'].setdefault(key, {'seen': 0, 'text': text})
        entry.update(seen=entry['seen'] + 1, lastAt=now_iso(), stage=stage, target=target, screenshot=screenshot)
        self.note('unknown_screen', key=key, stage=stage, target=target)
        return key, text

    def rules(self):
        """Hermes's rules as (id, description, pattern, fix); invalid ones skipped."""
        rules = []
        for rule_id, rule in self.data['rules'].items():
            try:
                re.compile(rule['pattern'])
            except (re.error, KeyError, TypeError):
                continue
            if rule.get('fix') in FIXES:
                rules.append((rule_id, rule.get('description') or rule_id.replace('_', ' '), rule['pattern'], rule['fix']))
        return rules

    # -- templates
    def overlay(self, calibration):
        """Learned templates replace calibrated ones for this run."""
        templates = calibration.setdefault('templates', {})
        for name, record in self.data['templates'].items():
            if Path(record.get('file', '')).is_file():
                templates[name] = {**record, 'learned': True}
        return calibration

    def save_template(self, name, crop, record, previous):
        folder = self.directory / 'templates'
        folder.mkdir(parents=True, exist_ok=True)
        stamp = datetime.now().strftime('%Y%m%d-%H%M%S')
        path = folder / f'{name}-{stamp}.png'
        cv2.imwrite(str(path), crop)
        old = self.data['templates'].get(name)
        record = {**record, 'file': str(path.resolve()), 'learnedFrom': previous.get('file', ''),
                  'count': (old or {}).get('count', 0) + 1}
        self.data['templates'][name] = record
        self.note('learned_template', template=name, file=str(path))
        return record


# --------------------------------------------------------------------------- learning a control

def learn_template(name, image, matcher, logical_size, store, page_top=PAGE_TOP, lines=None):
    """Find `name`'s label on `image` by OCR, crop the control, verify it is
    the one unique match, save it, and return (Match, detail) or (None, why)."""
    labels = LEARNABLE.get(name)
    if not labels:
        return None, 'this control has no text label to learn from'
    lines = lines if lines is not None else read_screen(image)
    if lines is None:
        return None, 'no OCR engine (install tesseract-ocr)'
    page_top_px = int(image.shape[0] * page_top)
    hits = distinct([box for label in labels for box in find_label(lines, label, page_top_px)])
    if not hits:
        return None, f'label {labels[0]!r} is not on screen'
    if len(hits) > 1:
        return None, f'label {labels[0]!r} appears {len(hits)} times; not guessing'
    scale = sv.screen_scale(image, logical_size)
    left, top, width, height = hits[0]
    pad = int(round(8 * scale))
    x0, y0 = max(0, left - pad), max(0, top - pad)
    x1, y1 = min(image.shape[1], left + width + pad), min(image.shape[0], top + height + pad)
    crop = image[y0:y1, x0:x1].copy()
    if crop.size == 0 or crop.shape[0] < 8 or crop.shape[1] < 8:
        return None, 'crop too small'

    previous = dict(matcher.record(name))
    record = sv.make_record(name, crop.shape, scale, (0, 0), logical_size, confidence=0.9)
    # Try it before keeping it: it must match here, at this spot, and nowhere else.
    folder = Path(tempfile.mkdtemp())
    trial = folder / f'{name}.png'
    cv2.imwrite(str(trial), crop)
    saved_record = matcher.calibration['templates'].get(name)
    matcher.calibration['templates'][name] = {**record, 'file': str(trial)}
    forget(matcher, name)
    gray = sv.to_gray(image)
    match = matcher.find(name, gray, scale)
    ambiguous = matcher.uniqueness(name, gray, scale, (x0, y0, x1 - x0, y1 - y0)) if match else 1.0
    ok = match is not None and abs(match.left - x0) <= 4 and abs(match.top - y0) <= 4 and ambiguous < record['confidence']
    if not ok:
        if saved_record is None:
            matcher.calibration['templates'].pop(name, None)
        else:
            matcher.calibration['templates'][name] = saved_record
        forget(matcher, name)
        shutil.rmtree(folder, ignore_errors=True)
        return None, 'the cropped control did not match uniquely'
    kept = store.save_template(name, crop, record, previous)
    matcher.calibration['templates'][name] = kept
    forget(matcher, name)
    shutil.rmtree(folder, ignore_errors=True)
    return matcher.find(name, gray, scale), f'learned {name} from the label {labels[0]!r} at ({left}, {top})'


def forget(matcher, name):
    matcher._raw.pop(name, None)  # noqa: SLF001 — cache owned by TemplateMatcher
    matcher._preferred_scale.pop(name, None)  # noqa: SLF001
    for key in [key for key in matcher._resized if key[0] == name]:  # noqa: SLF001
        matcher._resized.pop(key, None)  # noqa: SLF001
