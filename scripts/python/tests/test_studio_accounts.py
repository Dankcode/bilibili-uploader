"""Studio accounts: profiles, switching bookkeeping, the per-account channel
check and the sign-in gate on remote input. No browser is started.

Run: python3 -m unittest scripts/python/tests/test_studio_accounts.py
"""
import json
import os
import sys
import tempfile
import unittest
from datetime import timedelta
from pathlib import Path

import numpy as np

TMP = tempfile.mkdtemp(prefix='studio-accounts-test-')
os.environ.update({
    'YOUTUBE_STUDIO_ACCOUNTS_DIR': str(Path(TMP) / 'accounts'),
    'YOUTUBE_STUDIO_LEARN': 'off',
    'YOUTUBE_STUDIO_LEARN_DIR': str(Path(TMP) / 'learning'),
})
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import studio_accounts as accounts  # noqa: E402
import studio_remote as remote  # noqa: E402


def reset(data=None):
    accounts.save({'accounts': {}, 'active': '', 'previous': '', 'signin': None, **(data or {})})


class ProfileTests(unittest.TestCase):
    def setUp(self):
        reset()

    def test_without_accounts_firefox_opens_as_before(self):
        self.assertEqual(accounts.profile_argv('/usr/bin/firefox', 'https://studio.youtube.com'), ['/usr/bin/firefox', 'https://studio.youtube.com'])

    def test_with_an_active_account_every_launch_uses_its_profile(self):
        reset({'active': 'a', 'accounts': {'a': {'label': 'A', 'profileDir': '/p/a'}}})
        self.assertEqual(accounts.profile_argv('/usr/bin/firefox', 'U', new_instance=True), ['/usr/bin/firefox', '--profile', '/p/a', '--new-instance', 'U'])
        self.assertEqual(accounts.profile_argv('/usr/bin/firefox', 'U'), ['/usr/bin/firefox', '--profile', '/p/a', '--new-tab', 'U'])

    def test_new_profiles_turn_off_the_popups_that_broke_runs_and_never_store_passwords(self):
        profile = Path(TMP) / 'profile-x'
        accounts.write_prefs(profile)
        prefs = (profile / 'user.js').read_text()
        for line in ('"browser.translations.automaticallyPopup", false', '"browser.sessionstore.resume_from_crash", false', '"signon.rememberSignons", false'):
            self.assertIn(line, prefs)

    def test_ids_are_unique_slugs(self):
        reset({'accounts': {'prisma-whispers': {}}})
        self.assertEqual(accounts.slug('Prisma Whispers'), 'prisma-whispers-2')
        self.assertEqual(accounts.slug('!!'), 'account')


class ChannelCheckTests(unittest.TestCase):
    def test_reads_the_channel_name_under_your_channel_and_crops_it(self):
        reset()
        image = np.zeros((900, 1600, 3), np.uint8)
        lines = [
            {'text': 'Your channel', 'words': None, 'box': (88, 330, 72, 12)},
            {'text': 'Prisma Whispers', 'words': None, 'box': (80, 350, 92, 12)},
            {'text': 'Dashboard', 'words': None, 'box': (76, 400, 70, 14)},
        ]
        name, path = accounts.capture_channel_badge(image, lines, 'prisma')
        self.assertEqual(name, 'Prisma Whispers')
        self.assertTrue(Path(path).is_file())

    def test_the_active_accounts_check_replaces_the_calibrated_one(self):
        badge = Path(TMP) / 'badge.png'
        badge.write_bytes(b'png')
        reset({'active': 'b', 'accounts': {'a': {'label': 'A'}, 'b': {'label': 'B', 'badge': {'file': str(badge)}}}})
        calibration, account = accounts.apply_channel_check({'templates': {'channel_badge': {'file': 'old.png'}}})
        self.assertEqual(calibration['templates']['channel_badge']['file'], str(badge))
        self.assertEqual(account['label'], 'B')

    def test_an_account_without_a_check_drops_the_other_accounts_badge(self):
        reset({'active': 'a', 'accounts': {'a': {'label': 'A'}}})
        calibration, _ = accounts.apply_channel_check({'templates': {'channel_badge': {'file': 'old.png'}}})
        self.assertNotIn('channel_badge', calibration['templates'])

    def test_no_accounts_keeps_the_calibrated_check(self):
        reset()
        calibration, account = accounts.apply_channel_check({'templates': {'channel_badge': {'file': 'old.png'}}})
        self.assertIn('channel_badge', calibration['templates'])
        self.assertIsNone(account)


class GateTests(unittest.TestCase):
    def test_remote_input_only_while_a_sign_in_is_open(self):
        reset()
        self.assertFalse(remote.allowed())
        self.assertEqual(remote.main(['key', 'Return']), 3)
        reset({'signin': {'accountId': 'a', 'expiresAt': (accounts.now() + timedelta(minutes=5)).isoformat()}})
        self.assertTrue(remote.allowed())
        reset({'signin': {'accountId': 'a', 'expiresAt': (accounts.now() - timedelta(minutes=1)).isoformat()}})
        self.assertFalse(remote.allowed())

    def test_cancel_closes_the_sign_in(self):
        reset({'signin': {'accountId': 'a', 'expiresAt': (accounts.now() + timedelta(minutes=5)).isoformat()},
               'accounts': {'a': {'label': 'A', 'status': 'signing_in'}}})
        accounts.cmd_cancel_signin()
        data = accounts.load()
        self.assertIsNone(data['signin'])
        self.assertEqual(data['accounts']['a']['status'], 'not_signed_in')

    def test_public_view_has_no_profile_paths(self):
        reset({'accounts': {'a': {'label': 'A', 'profileDir': '/secret/profile', 'badge': {'file': '/x'}}}})
        text = json.dumps(accounts.public(accounts.load()))
        self.assertNotIn('/secret/profile', text)
        self.assertIn('"channelCheck": true', text)


if __name__ == '__main__':
    unittest.main()
