"""Self-learning: reading the screen, naming the situation, fixing it, and
re-learning a control from its label. Synthetic screens drawn with OpenCV
text; needs the tesseract binary (skipped without it).

Run: python3 -m unittest scripts/python/tests/test_studio_learning.py
"""
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

import cv2
import numpy as np

TMP = tempfile.mkdtemp(prefix='studio-learning-test-')
os.environ.update({
    'YOUTUBE_STUDIO_LEARN_DIR': str(Path(TMP) / 'learning'),
    'YOUTUBE_STUDIO_RUN_DIR': str(Path(TMP) / 'runs'),
    'YOUTUBE_STUDIO_LOCK': str(Path(TMP) / 'studio.lock'),
    'YOUTUBE_STUDIO_TEMPLATE_DIR': str(Path(TMP) / 'templates'),
    'YOUTUBE_STUDIO_POLL_SECONDS': '0.001',
    'YOUTUBE_STUDIO_ZOOM_SCALES': '1.0',
    'YOUTUBE_STUDIO_BROWSER_RESET': 'off',
})
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import studio_learning as sl  # noqa: E402
import studio_vision as sv  # noqa: E402
import youtube_studio_vision_uploader as uploader  # noqa: E402

W, H = 1600, 900
FONT = cv2.FONT_HERSHEY_SIMPLEX


def text(image, words, x, y, scale=0.7, color=(235, 235, 235), thickness=2):
    cv2.putText(image, words, (x, y), FONT, scale, color, thickness, cv2.LINE_AA)


def chrome(image, url):
    image[:90] = (40, 40, 40)
    text(image, url, 260, 60, 0.6, (220, 220, 220), 1)


def pill(image, label, x, y, fill=(70, 70, 70), color=(240, 240, 240)):
    (tw, th), _ = cv2.getTextSize(label, FONT, 0.7, 2)
    cv2.rectangle(image, (x, y), (x + tw + 40, y + 44), fill, -1)
    text(image, label, x + 20, y + 30, 0.7, color)
    return (x, y, tw + 40, 44)


def studio_screen(next_label='Next'):
    image = np.full((H, W, 3), 24, np.uint8)
    chrome(image, 'studio.youtube.com/channel/abc')
    text(image, 'Channel dashboard', 260, 200, 1.0)
    # Also on screen during a normal upload: must not read as a leftover dialog.
    text(image, 'Checks complete. No issues found.', 120, 850, 0.6, (200, 200, 200), 1)
    box = pill(image, next_label, 1400, 815)
    return image, box


def popup_screen():
    image, _ = studio_screen()
    cv2.rectangle(image, (1000, 120), (1500, 420), (45, 45, 45), -1)
    text(image, 'Try private translations in Firefox', 1020, 170, 0.6)
    text(image, 'translations never leave your device', 1020, 220, 0.55, (210, 210, 210), 1)
    cancel = pill(image, 'Cancel', 1150, 340, (45, 45, 45))
    pill(image, 'Translate', 1300, 340, (40, 90, 230))
    return image, cancel


HAS_OCR = bool(shutil.which('tesseract'))


@unittest.skipUnless(HAS_OCR, 'tesseract not installed')
class ReadingTests(unittest.TestCase):
    def test_names_a_firefox_popup_and_finds_its_own_cancel(self):
        image, cancel = popup_screen()
        lines = sl.read_screen(image)
        situation = sl.classify(lines, int(H * 0.1))
        self.assertEqual(situation['id'], 'browser_popup')
        box = sl.dismiss_target(lines, situation)
        self.assertIsNotNone(box)
        cx, cy = box[0] + box[2] / 2, box[1] + box[3] / 2
        self.assertTrue(cancel[0] <= cx <= cancel[0] + cancel[2] and cancel[1] <= cy <= cancel[1] + cancel[3])

    def test_another_site_in_front_is_not_studio(self):
        image = np.full((H, W, 3), 240, np.uint8)
        chrome(image, 'space.bilibili.com/33633128')
        situation = sl.classify(sl.read_screen(image), int(H * 0.1))
        self.assertEqual(situation['id'], 'not_studio')
        self.assertEqual(situation['fix'], 'open_studio_tab')

    def test_studio_page_is_not_a_situation(self):
        image, _ = studio_screen()
        self.assertIsNone(sl.classify(sl.read_screen(image), int(H * 0.1)))

    def test_words_inside_a_sentence_are_not_buttons(self):
        image, _ = popup_screen()
        lines = sl.read_screen(image)
        self.assertEqual(sl.find_label(lines, 'Never', 0, whole_line=True), [])


@unittest.skipUnless(HAS_OCR, 'tesseract not installed')
class LearningTests(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp(dir=TMP))
        self.store = sl.LearningStore(self.dir / 'learning')
        # Calibrated when Studio still wrote the button as NEXT.
        old, box = studio_screen(next_label='NEXT')
        crop = old[box[1]:box[1] + box[3], box[0]:box[0] + box[2]]
        (self.dir / 'templates').mkdir()
        cv2.imwrite(str(self.dir / 'templates' / 'next_button.png'), crop)
        record = sv.make_record('next_button', crop.shape, 1.0, (0, 0), (W, H), confidence=0.9)
        self.matcher = sv.TemplateMatcher(self.dir / 'templates', {'templates': {'next_button': record}})

    def test_relearns_a_restyled_button_from_its_label_and_remembers_it(self):
        image, box = studio_screen()
        self.assertIsNone(self.matcher.find('next_button', sv.to_gray(image), 1.0))
        match, detail = sl.learn_template('next_button', image, self.matcher, (W, H), self.store)
        self.assertIsNotNone(match, detail)
        self.assertTrue(box[0] <= match.click_x <= box[0] + box[2] and box[1] <= match.click_y <= box[1] + box[3])
        saved = self.store.data['templates']['next_button']
        self.assertTrue(Path(saved['file']).is_file())
        # A new run overlays it on the calibrated set and finds Next at once.
        calibration = sl.LearningStore(self.dir / 'learning').overlay({'templates': {}})
        fresh = sv.TemplateMatcher(self.dir / 'templates', calibration)
        self.assertIsNotNone(fresh.find('next_button', sv.to_gray(image), 1.0))

    def test_refuses_to_guess_when_the_label_is_not_unique(self):
        image, _ = studio_screen()
        pill(image, 'Next', 200, 600)
        match, detail = sl.learn_template('next_button', image, self.matcher, (W, H), self.store)
        self.assertIsNone(match)
        self.assertIn('appears 2 times', detail)
        self.assertNotIn('next_button', self.store.data['templates'])

    def test_controls_without_a_label_are_never_learned(self):
        image, _ = studio_screen()
        match, detail = sl.learn_template('channel_badge', image, self.matcher, (W, H), self.store)
        self.assertIsNone(match)


class StoreTests(unittest.TestCase):
    def test_a_fix_is_trusted_after_it_worked_and_dropped_when_it_keeps_failing(self):
        store = sl.LearningStore(Path(tempfile.mkdtemp(dir=TMP)))
        situation = {'id': 'leave_page_prompt', 'description': 'x', 'fix': 'restart_browser'}
        store.seen(situation, 'open_studio', 'dashboard_ready')
        self.assertIsNone(store.trusted_fix('leave_page_prompt'))
        store.outcome('leave_page_prompt', True)
        self.assertEqual(store.trusted_fix('leave_page_prompt'), 'restart_browser')
        store.outcome('leave_page_prompt', False)
        store.outcome('leave_page_prompt', False)
        self.assertIsNone(store.trusted_fix('leave_page_prompt'))
        self.assertTrue(store.gave_up('leave_page_prompt'))
        reloaded = sl.LearningStore(store.directory)
        self.assertEqual(reloaded.data['situations']['leave_page_prompt']['seen'], 1)


@unittest.skipUnless(HAS_OCR, 'tesseract not installed')
class RecoverTests(unittest.TestCase):
    """Session.recover end to end: a popup covers Studio, recover clicks the
    popup's Cancel with pyautogui (fake), and Next is found afterwards."""

    def test_dismisses_the_popup_then_finds_the_control(self):
        popup, cancel = popup_screen()
        clean, next_box = studio_screen()
        crop = clean[next_box[1]:next_box[1] + next_box[3], next_box[0]:next_box[0] + next_box[2]]
        folder = Path(tempfile.mkdtemp(dir=TMP))
        cv2.imwrite(str(folder / 'next_button.png'), crop)
        record = sv.make_record('next_button', crop.shape, 1.0, (0, 0), (W, H), confidence=0.9)
        matcher = sv.TemplateMatcher(folder, {'templates': {'next_button': record}})
        # Cover Next with the popup's shadow so it is not visible until dismissed.
        popup[next_box[1]:next_box[1] + next_box[3], next_box[0]:next_box[0] + next_box[2]] = 10

        class Desk:
            def __init__(self):
                self.screen, self.clicks = popup, []
            def screenshot(self):
                return self.screen.copy()
            def logical_size(self):
                return (W, H)
            def click(self, x, y):
                self.clicks.append((x, y))
                if cancel[0] <= x <= cancel[0] + cancel[2] and cancel[1] <= y <= cancel[1] + cancel[3]:
                    self.screen = clean

        desk = Desk()
        session = uploader.Session(desk, matcher, Path(TMP) / 'runs' / 'recover')
        session.store = sl.LearningStore(folder / 'learning')
        match = session.recover('next_button')
        self.assertIsNotNone(match)
        self.assertEqual(len(desk.clicks), 1)
        self.assertEqual(session.store.data['situations']['browser_popup']['fixed'], 1)


if __name__ == '__main__':
    unittest.main()
