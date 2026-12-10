"""Tests for the image-driven Studio uploader.

No real screen: a FakeStudio renders synthetic Studio "screens" (distinct
textured controls on a noisy background) and changes state when the uploader
clicks, types or scrolls. Templates are captured from it the same way
--calibrate captures them from a real display, at 2x (Retina) scale.

Run: python3 -m unittest discover -s scripts/python/tests
"""
import json
import os
import sys
import tempfile
import time as real_time
import unittest
from pathlib import Path

import cv2
import numpy as np

TMP = tempfile.mkdtemp(prefix='studio-vision-test-')
os.environ.update({
    'YOUTUBE_STUDIO_POLL_SECONDS': '0.001',
    'YOUTUBE_STUDIO_STEP_TIMEOUT_SECONDS': '1.5',
    'YOUTUBE_STUDIO_HUMAN_WAIT_SECONDS': '3',
    'YOUTUBE_STUDIO_UPLOAD_WAIT_MINUTES': '0.05',
    'YOUTUBE_STUDIO_RUN_DIR': str(Path(TMP) / 'runs'),
    'YOUTUBE_STUDIO_LOCK': str(Path(TMP) / 'studio.lock'),
    'YOUTUBE_STUDIO_TEMPLATE_DIR': str(Path(TMP) / 'templates'),
    'YOUTUBE_STUDIO_ZOOM_SCALES': '1.0',
    # Learning has its own tests (test_studio_learning.py); keep these screens OCR-free.
    'YOUTUBE_STUDIO_LEARN': 'off',
    'YOUTUBE_STUDIO_LEARN_DIR': str(Path(TMP) / 'learning'),
    'YOUTUBE_STUDIO_ACCOUNTS_DIR': str(Path(TMP) / 'accounts'),
})

HERE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(HERE))

import studio_vision as sv  # noqa: E402
import youtube_studio_vision_uploader as uploader  # noqa: E402


class FastTime:
    time = staticmethod(real_time.time)

    @staticmethod
    def sleep(_seconds):
        return None


uploader.time = FastTime
uploader.webbrowser.open = lambda *_args, **_kwargs: True

LOGICAL = (800, 600)
CONTROLS = {
    # name: (x, y, w, h) in logical px
    'dashboard_ready': (20, 20, 150, 30),
    'channel_badge': (700, 20, 60, 30),
    'create_button': (560, 20, 110, 30),
    'upload_videos_item': (560, 60, 140, 30),
    'select_files_button': (330, 300, 140, 36),
    'details_title_field': (60, 120, 420, 40),
    'details_description_field': (60, 180, 420, 80),
    'not_made_for_kids_radio': (60, 300, 220, 26),
    'made_for_kids_radio': (60, 270, 220, 26),
    'show_more_button': (60, 360, 120, 28),
    'tags_field': (60, 400, 300, 30),
    'next_button': (660, 540, 90, 34),
    'visibility_tab_button': (600, 70, 130, 26),
    'visibility_step_marker': (60, 90, 160, 30),
    'private_radio': (60, 150, 140, 26),
    'unlisted_radio': (60, 190, 140, 26),
    'public_radio': (60, 230, 140, 26),
    'copy_link_button': (720, 160, 40, 30),
    'upload_complete_marker': (60, 545, 200, 26),
    'save_button': (560, 540, 90, 34),
    'publish_button': (460, 540, 90, 34),
    'finished_dialog_marker': (260, 240, 280, 40),
    'published_dialog_marker': (260, 240, 280, 40),
    'close_dialog_button': (460, 300, 90, 30),
    'signed_out_marker': (320, 260, 160, 40),
    'challenge_marker': (320, 320, 160, 40),
    'upload_limit_marker': (250, 200, 300, 40),
}


def patch_for(name, width, height):
    rng = np.random.default_rng(abs(hash(name)) % (2 ** 32))
    base = rng.integers(0, 256, size=(max(2, height // 6), max(2, width // 6), 3), dtype=np.uint8)
    patch = cv2.resize(base, (width, height), interpolation=cv2.INTER_NEAREST)
    cv2.putText(patch, name[:12], (4, max(12, height // 2)), cv2.FONT_HERSHEY_SIMPLEX, height / 60, (255, 255, 255), max(1, height // 30))
    return patch


class FakeStudio:
    """A tiny state machine standing in for the Studio web page."""

    def __init__(self, scale=2.0, start='dashboard', upload_polls=3, link='https://youtu.be/AbCdEfGhIjK', publish_wording=True):
        self.publish_wording = publish_wording
        self.scale = scale
        self.state = start
        self.scrolled = False
        self.tags_open = False
        self.nexts = 0
        self.polls_on_visibility = 0
        self.upload_polls = upload_polls
        self.link = link
        self.clipboard_text = ''
        self.focused = None
        self.typed = {}
        self.clicked = []
        self.human_after = None
        self.screens = 0
        background_rng = np.random.default_rng(7)
        noise = background_rng.integers(20, 60, size=(LOGICAL[1] // 10, LOGICAL[0] // 10, 3), dtype=np.uint8)
        self.background_2x = cv2.resize(noise, (LOGICAL[0] * 2, LOGICAL[1] * 2), interpolation=cv2.INTER_LINEAR)
        self.file_dialog_open = False
        self.path_pasted = False

    # -- what is on screen
    def visible(self):
        state = self.state
        if state == 'signed_out':
            return ['signed_out_marker']
        if state == 'limit':
            return ['dashboard_ready', 'create_button', 'upload_limit_marker']
        if state == 'dashboard':
            return ['dashboard_ready', 'channel_badge', 'create_button']
        if state == 'menu':
            return ['dashboard_ready', 'channel_badge', 'create_button', 'upload_videos_item']
        if state == 'dialog':
            return ['select_files_button']
        if state == 'details':
            names = ['details_title_field', 'details_description_field', 'next_button', 'visibility_tab_button']
            if self.scrolled:
                names += ['not_made_for_kids_radio', 'made_for_kids_radio', 'show_more_button']
                if self.tags_open:
                    names.append('tags_field')
            return names
        if state == 'visibility':
            names = ['visibility_step_marker', 'private_radio', 'unlisted_radio', 'public_radio', 'copy_link_button', 'save_button', 'publish_button']
            if self.polls_on_visibility >= self.upload_polls:
                names.append('upload_complete_marker')
            return names
        if state == 'finished':
            return ['finished_dialog_marker', 'close_dialog_button']
        if state == 'published':
            # Studio words the confirmation differently after PUBLISH.
            return ['published_dialog_marker', 'close_dialog_button']
        return []

    # -- Desktop interface
    def logical_size(self):
        return LOGICAL

    def screenshot(self):
        self.screens += 1
        if self.human_after is not None and self.state in ('signed_out', 'details') and self.screens >= self.human_after:
            self.state = 'dashboard'
            self.human_after = None  # the person steps in once
        if self.state == 'visibility':
            self.polls_on_visibility += 1
        # Render the page at 2x, then let a 1x display downsample it — the way
        # the same browser window looks on a Retina panel vs an external monitor.
        image = self.background_2x.copy()
        for name in self.visible():
            x, y, w, h = CONTROLS[name]
            px, py, pw, ph = [int(round(value * 2)) for value in (x, y, w, h)]
            image[py:py + ph, px:px + pw] = patch_for(name, pw, ph)
        if self.scale == 2.0:
            return image
        size = (int(LOGICAL[0] * self.scale), int(LOGICAL[1] * self.scale))
        return cv2.resize(image, size, interpolation=cv2.INTER_AREA)

    def _hit(self, x, y):
        for name in self.visible():
            cx, cy, cw, ch = CONTROLS[name]
            if cx <= x < cx + cw and cy <= y < cy + ch:
                return name
        return None

    def click(self, x, y):
        name = self._hit(x, y)
        self.clicked.append(name)
        self.focused = name
        transitions = {
            ('dashboard', 'create_button'): 'menu',
            ('menu', 'upload_videos_item'): 'dialog',
            ('finished', 'close_dialog_button'): 'done',
            ('published', 'close_dialog_button'): 'done',
        }
        if (self.state, name) in transitions:
            self.state = transitions[(self.state, name)]
        elif name == 'select_files_button':
            self.file_dialog_open = True
        elif name == 'show_more_button':
            self.tags_open = True
        elif name == 'visibility_tab_button' and self.state == 'details':
            self.state = 'visibility'
        elif name == 'next_button' and self.state == 'details':
            self.nexts += 1
            if self.nexts >= 3:
                self.state = 'visibility'
        elif name == 'copy_link_button':
            self.clipboard_text = self.link
        elif name == 'save_button' and self.state == 'visibility':
            self.state = 'finished'
        elif name == 'publish_button' and self.state == 'visibility':
            self.state = 'published' if self.publish_wording else 'finished'

    def paste(self, text, replace=True):
        if self.file_dialog_open:
            self.path_pasted = text
            return
        self.typed[self.focused] = text

    def read_field(self):
        return self.typed.get(self.focused, '')

    def press(self, key):
        if key == 'enter' and self.file_dialog_open and self.path_pasted:
            self.file_dialog_open = False
            self.state = 'details'

    def hotkey(self, *keys):
        return None

    def park(self, x, y):
        self.parked = (x, y)

    def wait_file_dialog(self, timeout=30.0):
        return self.file_dialog_open

    def scroll(self, x, y, clicks):
        if self.state == 'details':
            self.scrolled = True

    def clipboard(self):
        return self.clipboard_text

    def clear_clipboard(self):
        self.clipboard_text = ''


def calibrate_from(fake_factory, template_dir, skip=()):
    """Capture every template from the fake screens, like --calibrate does."""
    calibration = {'version': 1, 'templates': {}}
    template_dir = Path(template_dir)
    template_dir.mkdir(parents=True, exist_ok=True)
    fake = fake_factory()
    for name, (x, y, w, h) in CONTROLS.items():
        if name in skip:
            continue
        canvas = fake.background_2x.copy()
        s = 2.0
        px, py, pw, ph = [int(round(value * s)) for value in (x, y, w, h)]
        canvas[py:py + ph, px:px + pw] = patch_for(name, pw, ph)
        crop = canvas[py:py + ph, px:px + pw]
        cv2.imwrite(str(template_dir / f'{name}.png'), crop)
        # click 10px right of the left edge for text fields, centre otherwise
        offset = (-(w / 2) + 10, 0) if name.endswith('_field') else (0, 0)
        calibration['templates'][name] = sv.make_record(name, crop.shape, s, offset, LOGICAL)
    sv.save_calibration(template_dir, calibration)
    return calibration


def payload(**overrides):
    video = Path(TMP) / 'clip.mp4'
    video.write_bytes(b'not a real video')
    base = {'videoPath': str(video), 'title': 'Cats <3 compilation', 'description': 'Line one\nLine <two>',
            'tags': ['cats', 'funny cats', '#shorts'], 'privacyStatus': 'private', 'madeForKids': False, 'verifyCompletion': True}
    base.update(overrides)
    return sv.parse_payload(json.dumps(base))


class TextTests(unittest.TestCase):
    def test_title_description_tags_are_made_acceptable_to_studio(self):
        self.assertEqual(sv.clean_title('  a <b>  c ' + 'x' * 200)[:8], 'a b c xx')
        self.assertLessEqual(len(sv.clean_title('x' * 300)), 100)
        self.assertEqual(sv.clean_description('a <b>\r\nc'), 'a b\nc')
        self.assertEqual(sv.clean_tags('cats, funny cats,#shorts,cats'), ['cats', 'funny cats', 'shorts'])
        self.assertEqual(sv.clean_tags('one two'), ['one', 'two'])
        self.assertLessEqual(sum(len(tag) + 1 for tag in sv.clean_tags(['t' * 60] * 20)), 500)

    def test_video_links_parse_from_every_form_studio_copies(self):
        for text in ('https://youtu.be/AbCdEfGhIjK', 'https://www.youtube.com/watch?v=AbCdEfGhIjK&t=1',
                     'https://youtube.com/shorts/AbCdEfGhIjK', 'https://studio.youtube.com/video/AbCdEfGhIjK/edit'):
            self.assertEqual(sv.parse_video_link(text)['videoId'], 'AbCdEfGhIjK', text)
        self.assertIsNone(sv.parse_video_link('https://example.com/AbCdEfGhIjK'))
        self.assertIsNone(sv.parse_video_link(''))

    def test_payload_requires_a_path_and_title_and_normalises_privacy(self):
        with self.assertRaises(ValueError):
            sv.parse_payload('{"title": "x"}')
        with self.assertRaises(ValueError):
            sv.parse_payload('{"videoPath": "/x", "title": "<>"}')
        self.assertEqual(sv.parse_payload('{"videoPath": "/x", "title": "t", "privacyStatus": "weird"}')['privacyStatus'], 'private')

    def test_manifest_is_valid_and_lists_required_templates(self):
        manifest = sv.load_manifest(uploader.MANIFEST_PATH)
        required = {name for name, spec in manifest['templates'].items() if spec.get('required')}
        self.assertTrue({'create_button', 'select_files_button', 'next_button', 'save_button', 'copy_link_button'} <= required)
        status = sv.calibration_status(manifest, {'templates': {}}, Path(TMP) / 'empty')
        self.assertEqual(set(status['missingRequired']), required | {' or '.join(group) for group in manifest.get('requiredAny', [])})


class MatchingTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dir = Path(TMP) / 'match-templates'
        cls.calibration = calibrate_from(lambda: FakeStudio(scale=2.0), cls.dir)

    def test_templates_captured_at_2x_match_on_2x_and_1x_screens_with_logical_click_points(self):
        for scale in (2.0, 1.0):
            fake = FakeStudio(scale=scale)
            matcher = sv.TemplateMatcher(self.dir, self.calibration)
            shot = fake.screenshot()
            match = matcher.find('create_button', sv.to_gray(shot), sv.screen_scale(shot, LOGICAL))
            self.assertIsNotNone(match, f'scale {scale}')
            x, y, w, h = CONTROLS['create_button']
            self.assertLessEqual(abs(match.click_x - (x + w / 2)), 2)
            self.assertLessEqual(abs(match.click_y - (y + h / 2)), 2)

    def test_click_offset_is_applied_in_logical_pixels(self):
        fake = FakeStudio()
        fake.state = 'details'
        shot = fake.screenshot()
        matcher = sv.TemplateMatcher(self.dir, self.calibration)
        match = matcher.find('details_title_field', sv.to_gray(shot), 2.0)
        x, _, _, _ = CONTROLS['details_title_field']
        self.assertLessEqual(abs(match.click_x - (x + 10)), 2)

    def test_absent_controls_do_not_match(self):
        fake = FakeStudio()
        shot = fake.screenshot()
        matcher = sv.TemplateMatcher(self.dir, self.calibration)
        self.assertIsNone(matcher.find('save_button', sv.to_gray(shot), 2.0))
        self.assertIsNone(matcher.find('never_calibrated', sv.to_gray(shot), 2.0))

    def test_region_search_and_same_spot(self):
        fake = FakeStudio()
        gray = sv.to_gray(fake.screenshot())
        matcher = sv.TemplateMatcher(self.dir, self.calibration)
        first = matcher.find('create_button', gray, 2.0)
        again = matcher.find('create_button', gray, 2.0, region=sv.region_around(first))
        self.assertTrue(sv.same_spot(first, again))
        self.assertIsNone(matcher.find('dashboard_ready', gray, 2.0, region=sv.region_around(first)))

    def test_plan_requirements_names_missing_templates_before_touching_the_browser(self):
        partial = Path(TMP) / 'partial-templates'
        calibration = calibrate_from(lambda: FakeStudio(), partial, skip=('public_radio', 'publish_button', 'tags_field'))
        matcher = sv.TemplateMatcher(partial, calibration)
        missing, warnings = sv.plan_requirements(payload(privacyStatus='public'), matcher)
        self.assertEqual(missing, ['public_radio', 'publish_button', 'tags_field'])
        self.assertEqual(warnings, [])


class FieldTextTests(unittest.TestCase):
    def test_browser_whitespace_differences_are_equal(self):
        self.assertTrue(sv.same_field_text('Cats  3 compilation', '\u00a0Cats 3\u3000compilation \n'))
        self.assertTrue(sv.same_field_text('Line one\nLine two', 'Line one\r\nLine two\n'))
        self.assertTrue(sv.same_field_text('Cafe\u0301', 'Caf\u00e9'))

    def test_real_differences_are_not_equal(self):
        self.assertFalse(sv.same_field_text('Cats 3 compilation', 'Cats 4 compilation'))
        self.assertFalse(sv.same_field_text('Cats 3 compilation', ''))
        self.assertFalse(sv.same_field_text('Line one\nLine two', 'Line one Line two'))

    def test_describe_difference_gives_lengths_and_first_mismatch(self):
        note = sv.describe_field_difference('Cats 3 compilation', 'Cats 4 compilation')
        self.assertIn('expected 18 chars', note)
        self.assertIn('read back 18 chars', note)
        self.assertIn('index 5', note)


class ReadFieldTests(unittest.TestCase):
    def desktop(self, clipboard_values):
        desk = uploader.Desktop.__new__(uploader.Desktop)
        values = list(clipboard_values)
        state = {'copied': ''}
        class Clip:
            @staticmethod
            def copy(text): state['copied'] = text
            @staticmethod
            def paste(): return values.pop(0) if values else state['copied']
        class Gui:
            @staticmethod
            def hotkey(*keys): return None
        desk.pyperclip, desk.pyautogui, desk.modifier = Clip, Gui, 'ctrl'
        return desk

    def test_read_field_waits_for_the_browser_to_fill_the_clipboard(self):
        desk = self.desktop(['', '', 'Cats 3'])
        self.assertEqual(desk.read_field(), 'Cats 3')


class FlowTests(unittest.TestCase):
    def setUp(self):
        self.dir = Path(TMP) / f'flow-{self._testMethodName}'
        self.calibration = calibrate_from(lambda: FakeStudio(), self.dir)

    def session(self, fake):
        matcher = sv.TemplateMatcher(self.dir, self.calibration)
        return uploader.Session(fake, matcher, Path(TMP) / 'runs' / self._testMethodName)

    def test_stale_clipboard_stops_before_save_and_preserves_sent_state(self):
        fake = FakeStudio()
        fake.read_field = lambda: 'stale clipboard text'
        with self.assertRaises(uploader.StudioError) as caught:
            uploader.upload(payload(), self.session(fake))
        self.assertTrue(caught.exception.sent)
        self.assertIn('does not match', str(caught.exception))
        self.assertNotIn('save_button', fake.clicked)

    def test_title_read_back_with_browser_whitespace_still_verifies(self):
        fake = FakeStudio()
        reads = {'n': 0}
        def read_field():
            text = fake.typed.get(fake.focused, '')
            if fake.focused == 'details_title_field':
                return '\u00a0' + text.replace(' ', '\u00a0 ') + '\n'
            return text
        fake.read_field = read_field
        link = uploader.upload(payload(), self.session(fake))
        self.assertEqual(link['videoId'], 'AbCdEfGhIjK')
        self.assertIn('save_button', fake.clicked)

    def test_empty_first_read_is_retried_after_clicking_the_field_again(self):
        fake = FakeStudio()
        original = fake.read_field
        reads = {'n': 0}
        def read_field():
            reads['n'] += 1
            return '' if reads['n'] == 1 else original()
        fake.read_field = read_field
        uploader.upload(payload(), self.session(fake))
        self.assertGreaterEqual(fake.clicked.count('details_title_field'), 2)
        self.assertIn('save_button', fake.clicked)

    def test_unverified_field_saves_a_fresh_screenshot_and_reports_the_difference(self):
        fake = FakeStudio()
        fake.read_field = lambda: 'stale clipboard text'
        session = self.session(fake)
        before = {}
        original_grab = session.grab
        def grab():
            before['n'] = before.get('n', 0) + 1
            return original_grab()
        session.grab = grab
        original_paste = fake.paste
        def paste(text, replace=True):
            before['at_paste'] = before.get('n', 0)
            original_paste(text, replace)
        fake.paste = paste
        with self.assertRaises(uploader.StudioError) as caught:
            uploader.upload(payload(), session)
        message = str(caught.exception)
        self.assertIn('expected', message)
        self.assertIn('read back', message)
        self.assertGreater(before['n'], before['at_paste'])

    def test_missing_channel_reference_is_refused_before_upload(self):
        self.calibration['templates'].pop('channel_badge')
        fake = FakeStudio()
        with self.assertRaises(uploader.StudioError) as caught:
            uploader.upload(payload(), self.session(fake))
        self.assertFalse(caught.exception.sent)
        self.assertIn('channel_badge', str(caught.exception))
        self.assertEqual(fake.clicked, [])

    def test_requested_tags_are_not_silently_skipped(self):
        fake = FakeStudio()
        original = fake.visible
        fake.visible = lambda: [name for name in original() if name != 'tags_field']
        with self.assertRaises(uploader.StudioError) as caught:
            uploader.upload(payload(), self.session(fake))
        self.assertTrue(caught.exception.sent)
        self.assertIn('tags_field', str(caught.exception))
        self.assertNotIn('save_button', fake.clicked)

    def test_full_private_upload_fills_every_field_and_returns_the_link(self):
        fake = FakeStudio()
        session = self.session(fake)
        link = uploader.upload(payload(), session)
        self.assertEqual(link['videoId'], 'AbCdEfGhIjK')
        self.assertEqual(link['url'], 'https://www.youtube.com/watch?v=AbCdEfGhIjK')
        confirmation = cv2.imread(link['screenshot'])
        self.assertIsNotNone(confirmation)
        self.assertIsNotNone(session.matcher.find('finished_dialog_marker', sv.to_gray(confirmation), fake.scale))
        self.assertEqual(fake.typed['details_title_field'], 'Cats 3 compilation')
        self.assertEqual(fake.typed['details_description_field'], 'Line one\nLine two')
        self.assertEqual(fake.typed['tags_field'], 'cats,funny cats,shorts,')
        self.assertIn('not_made_for_kids_radio', fake.clicked)
        self.assertIn('private_radio', fake.clicked)
        self.assertIn('save_button', fake.clicked)
        self.assertNotIn('publish_button', fake.clicked)
        self.assertEqual(fake.state, 'done')
        self.assertTrue(session.sent)
        # Studio must finish receiving the file before SAVE is clicked.
        self.assertGreaterEqual(fake.polls_on_visibility, fake.upload_polls)

    def test_direct_visibility_shortcut_and_uncalibrated_fallback(self):
        fake = FakeStudio()
        uploader.upload(payload(verifyCompletion=False), self.session(fake))
        self.assertIn('visibility_tab_button', fake.clicked)
        self.assertEqual(fake.nexts, 0)
        self.calibration['templates'].pop('visibility_tab_button')
        fallback = FakeStudio()
        uploader.upload(payload(verifyCompletion=False), self.session(fallback))
        self.assertEqual(fallback.nexts, 3)
        self.assertIn('save_button', fallback.clicked)

    def test_default_submission_does_not_wait_for_upload_checks(self):
        fake = FakeStudio(upload_polls=100000)
        result = uploader.upload(payload(verifyCompletion=False), self.session(fake))
        self.assertEqual(result['deliveryStatus'], 'submitted')
        self.assertLess(fake.polls_on_visibility, fake.upload_polls)
        self.assertIn('save_button', fake.clicked)
        self.assertTrue(Path(result['screenshot']).is_file())

    def test_public_made_for_kids_upload_uses_the_matching_controls(self):
        fake = FakeStudio()
        uploader.upload(payload(privacyStatus='public', madeForKids=True, tags=[]), self.session(fake))
        self.assertIn('made_for_kids_radio', fake.clicked)
        self.assertIn('public_radio', fake.clicked)
        self.assertIn('publish_button', fake.clicked)
        self.assertNotIn('tags_field', fake.typed)
        # PUBLISH ends on Studio's own wording, not the SAVE dialog's.
        self.assertEqual(fake.state, 'done')

    def test_publish_accepts_either_confirmation_wording(self):
        # Only the SAVE wording is calibrated, and Studio shows it after PUBLISH.
        partial = Path(TMP) / 'save-wording-only'
        calibration = calibrate_from(lambda: FakeStudio(), partial, skip=('published_dialog_marker',))
        matcher = sv.TemplateMatcher(partial, calibration)
        fake = FakeStudio(publish_wording=False)
        session = uploader.Session(fake, matcher, Path(TMP) / 'runs' / self._testMethodName)
        uploader.upload(payload(privacyStatus='public', tags=[]), session)
        self.assertEqual(fake.state, 'done')

    def test_publish_fails_by_name_when_no_confirmation_wording_is_calibrated(self):
        bare = Path(TMP) / 'no-confirmation'
        calibration = calibrate_from(lambda: FakeStudio(), bare, skip=('published_dialog_marker', 'finished_dialog_marker'))
        matcher = sv.TemplateMatcher(bare, calibration)
        fake = FakeStudio()
        session = uploader.Session(fake, matcher, Path(TMP) / 'runs' / self._testMethodName)
        with self.assertRaises(uploader.StudioError) as caught:
            uploader.upload(payload(privacyStatus='public', tags=[]), session)
        self.assertIn('published_dialog_marker', str(caught.exception))
        self.assertTrue(caught.exception.sent)

    def test_signed_out_browser_waits_for_a_person_then_continues(self):
        fake = FakeStudio(start='signed_out')
        fake.human_after = 6
        link = uploader.upload(payload(), self.session(fake))
        self.assertEqual(link['videoId'], 'AbCdEfGhIjK')

    def test_leftover_upload_dialog_waits_for_a_person_and_types_nothing(self):
        fake = FakeStudio(start='details')
        fake.human_after = 6  # the person closes the old dialog
        link = uploader.upload(payload(), self.session(fake))
        self.assertEqual(link['videoId'], 'AbCdEfGhIjK')
        self.assertEqual(fake.clicked[0], 'dashboard_ready', 'nothing in the old dialog was touched')

    def test_leftover_upload_dialog_nobody_closes_fails_as_not_sent(self):
        fake = FakeStudio(start='details')
        with self.assertRaises(uploader.StudioError) as caught:
            uploader.upload(payload(), self.session(fake))
        self.assertFalse(caught.exception.sent)
        self.assertIn('upload dialog open', str(caught.exception))

    def test_leftover_dialog_restarts_the_browser_and_runs_again(self):
        fake = FakeStudio(start='details')
        resets = []
        saved = uploader.reset_browser
        def fake_reset(session):
            resets.append(session.stage)
            fake.state = 'dashboard'  # fresh window, no dialog
            return True
        uploader.reset_browser = fake_reset
        try:
            link = uploader.upload_with_recovery(payload(), self.session(fake))
        finally:
            uploader.reset_browser = saved
        self.assertEqual(link['videoId'], 'AbCdEfGhIjK')
        self.assertEqual(resets, ['open_studio'])

    def test_recovery_gives_up_after_one_restart(self):
        fake = FakeStudio(start='details')
        saved = uploader.reset_browser
        calls = []
        uploader.reset_browser = lambda session: calls.append(1) or True  # screen never changes
        try:
            with self.assertRaises(uploader.StudioError) as caught:
                uploader.upload_with_recovery(payload(), self.session(fake))
        finally:
            uploader.reset_browser = saved
        self.assertEqual(len(calls), 1)
        self.assertFalse(caught.exception.sent)
        self.assertIn('after 1 browser restart', str(caught.exception))

    def test_failures_after_the_file_was_sent_are_never_rerun(self):
        saved = (uploader.reset_browser, uploader.upload)
        calls = []
        def sent_failure(payload_, session):
            raise uploader.StudioError('choose_file', 'Studio did not accept the file', sent=True)
        uploader.upload = sent_failure
        uploader.reset_browser = lambda session: calls.append(1) or True
        try:
            with self.assertRaises(uploader.StudioError) as caught:
                uploader.upload_with_recovery(payload(), self.session(FakeStudio()))
        finally:
            uploader.reset_browser, uploader.upload = saved
        self.assertEqual(calls, [])
        self.assertTrue(caught.exception.sent)

    def test_nobody_signing_in_fails_cleanly_as_not_sent(self):
        fake = FakeStudio(start='signed_out')
        with self.assertRaises(uploader.StudioError) as caught:
            uploader.upload(payload(), self.session(fake))
        self.assertFalse(caught.exception.sent)
        self.assertIn('signed out marker', str(caught.exception))

    def test_daily_limit_before_file_selection_is_deferrable_and_not_sent(self):
        fake = FakeStudio(start='limit')
        with self.assertRaises(uploader.StudioError) as caught:
            uploader.upload(payload(), self.session(fake))
        self.assertTrue(caught.exception.deferrable)
        self.assertFalse(caught.exception.sent)
        self.assertEqual(caught.exception.code, uploader.EXIT_STOPPED)

    def test_file_picker_that_never_opens_types_nothing_and_is_not_sent(self):
        fake = FakeStudio()
        fake.wait_file_dialog = lambda timeout=30.0: False
        with self.assertRaises(uploader.StudioError) as caught:
            uploader.upload(payload(), self.session(fake))
        self.assertFalse(caught.exception.sent)
        self.assertEqual(caught.exception.stage, 'choose_file')
        self.assertIn('file picker did not open', str(caught.exception))
        self.assertFalse(fake.path_pasted)

    def test_failure_after_the_file_is_submitted_reports_sent_with_a_screenshot(self):
        fake = FakeStudio(upload_polls=10 ** 9)
        session = self.session(fake)
        with self.assertRaises(uploader.StudioError) as caught:
            uploader.upload(payload(), session)
        self.assertTrue(caught.exception.sent)
        self.assertEqual(caught.exception.stage, 'wait_upload')
        self.assertTrue(list((Path(TMP) / 'runs' / self._testMethodName).glob('upload-not-complete.png')))

    def test_unreadable_link_still_saves_then_fails_as_sent(self):
        fake = FakeStudio(link='')
        with self.assertRaises(uploader.StudioError) as caught:
            uploader.upload(payload(), self.session(fake))
        self.assertTrue(caught.exception.sent)
        self.assertEqual(fake.state, 'done')
        self.assertIn('Receipts', str(caught.exception))

    def test_wrong_channel_is_refused_before_anything_is_clicked(self):
        fake = FakeStudio()
        original = fake.visible
        fake.visible = lambda: [name for name in original() if name != 'channel_badge']
        with self.assertRaises(uploader.StudioError) as caught:
            uploader.upload(payload(), self.session(fake))
        self.assertEqual(caught.exception.stage, 'verify_channel')
        self.assertEqual(fake.clicked, [])

    def test_missing_file_is_bad_input(self):
        with self.assertRaises(uploader.StudioError) as caught:
            uploader.upload(payload(videoPath=str(Path(TMP) / 'nope.mp4')), self.session(FakeStudio()))
        self.assertEqual(caught.exception.code, uploader.EXIT_BAD_INPUT)


class StudioWindowTests(unittest.TestCase):
    """Opening Studio reuses the signed-in window instead of the default browser."""

    def setUp(self):
        self.calls = []
        self.saved = (uploader.sys.platform, uploader.shutil.which, uploader.subprocess.run, uploader.time.sleep)
        uploader.sys.platform = 'linux'
        uploader.shutil.which = lambda name: '/usr/bin/xdotool'
        uploader.time.sleep = lambda seconds: None

    def tearDown(self):
        uploader.sys.platform, uploader.shutil.which, uploader.subprocess.run, uploader.time.sleep = self.saved

    def desktop(self):
        calls = self.calls
        class Desk:
            def hotkey(self, *keys): calls.append(('hotkey', keys))
            def paste(self, text, replace=True): calls.append(('paste', text))
            def press(self, key): calls.append(('press', key))
        return Desk()

    def run_with(self, window_ids):
        def fake_run(args, **kwargs):
            self.calls.append(('run', tuple(args)))
            class Result: stdout = window_ids
            return Result()
        uploader.subprocess.run = fake_run
        return uploader.open_in_studio_window(self.desktop())

    def test_opens_the_dashboard_in_a_new_tab_without_typing_into_the_page(self):
        saved = (uploader.os.readlink, uploader.shutil.which)
        uploader.os.readlink = lambda path: '/usr/lib/firefox/firefox'
        uploader.shutil.which = lambda name: f'/usr/bin/{name}'
        try:
            self.assertTrue(self.run_with('4194326\n'))
        finally:
            uploader.os.readlink, uploader.shutil.which = saved
        runs = [call[1] for call in self.calls if call[0] == 'run']
        self.assertIn(('xdotool', 'windowactivate', '--sync', '4194326'), runs)
        self.assertIn(('/usr/bin/firefox', '--new-tab', uploader.STUDIO_URL), runs)
        self.assertFalse([args for args in runs if args[:2] in (('xdotool', 'key'), ('xdotool', 'type'))],
                         'never sends keystrokes: they can land in a Studio form field')

    def test_unknown_browser_falls_back_instead_of_typing(self):
        saved = uploader.os.readlink
        uploader.os.readlink = lambda path: '/usr/bin/some-browser'
        try:
            self.assertFalse(self.run_with('4194326\n'))
        finally:
            uploader.os.readlink = saved
        self.assertFalse([call for call in self.calls if call[0] == 'run' and call[1][:2] in (('xdotool', 'key'), ('xdotool', 'type'))])

    def test_window_title_pattern_matches_firefox_studio_but_not_a_chrome_url_tab(self):
        import re
        pattern = re.compile(uploader.STUDIO_WINDOW_NAME)
        self.assertTrue(pattern.search('Channel dashboard - YouTube Studio — Mozilla Firefox'))
        self.assertTrue(pattern.search('YouTube Creator Studio — Mozilla Firefox'))
        self.assertFalse(pattern.search('studio.youtube.com - Google Chrome'))

    def test_falls_back_when_no_studio_window_is_open(self):
        self.assertFalse(self.run_with(''))
        self.assertEqual([call for call in self.calls if call[0] == 'run' and call[1][1] != 'search'], [])


class ClipboardTests(unittest.TestCase):
    def test_linux_clipboard_helper_never_inherits_stdout(self):
        seen = {}
        saved = uploader.subprocess.Popen
        class Fake:
            def __init__(self, args, **kwargs):
                seen.update(kwargs, args=args)
            def communicate(self, input=None, timeout=None):
                seen['input'] = input
        uploader.subprocess.Popen = Fake
        try:
            uploader.linux_clipboard_copy('https://studio.youtube.com')
        finally:
            uploader.subprocess.Popen = saved
        self.assertEqual(seen['args'], ['xclip', '-selection', 'clipboard'])
        self.assertIs(seen['stdout'], uploader.subprocess.DEVNULL)
        self.assertIs(seen['stderr'], uploader.subprocess.DEVNULL)
        self.assertTrue(seen['start_new_session'])
        self.assertEqual(seen['input'], b'https://studio.youtube.com')


class CliTests(unittest.TestCase):
    def test_uncalibrated_run_reports_a_clean_not_sent_result(self):
        import subprocess
        env = {**os.environ, 'YOUTUBE_STUDIO_TEMPLATE_DIR': str(Path(TMP) / 'never')}
        video = Path(TMP) / 'cli.mp4'
        video.write_bytes(b'x')
        completed = subprocess.run(
            [sys.executable, str(HERE / 'youtube_studio_vision_uploader.py'), '--payload', json.dumps({'videoPath': str(video), 'title': 't'})],
            capture_output=True, text=True, env=env, timeout=60, stdin=subprocess.DEVNULL,
        )
        self.assertEqual(completed.returncode, uploader.EXIT_BAD_INPUT)
        line = [entry for entry in completed.stdout.splitlines() if entry.startswith('STUDIO_RESULT ')][-1]
        result = json.loads(line[len('STUDIO_RESULT '):])
        self.assertFalse(result['ok'])
        self.assertFalse(result['sent'])
        self.assertIn('--calibrate', result['error'])


if __name__ == '__main__':
    unittest.main()
