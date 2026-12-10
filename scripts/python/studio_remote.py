"""The upload computer's screen, for signing in from another computer.

  python3 studio_remote.py shot [width]     JPEG of the screen on stdout
  python3 studio_remote.py size             {"width":..,"height":..} (logical px)
  python3 studio_remote.py click FX FY      click at a fraction of the screen (0..1)
  python3 studio_remote.py type             type the text read from stdin
  python3 studio_remote.py key NAME         one key from a short list

Input (click/type/key) is accepted only while a sign-in is open in the
accounts registry, so this is not a standing remote control. Typed text
comes on stdin (never on the command line, where `ps` would show it), goes to
xdotool on stdin, and is never logged or echoed.
"""
import json
import os
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import studio_accounts as accounts  # noqa: E402

KEYS = {'Return', 'Tab', 'shift+Tab', 'BackSpace', 'Escape', 'Up', 'Down', 'Left', 'Right', 'space', 'ctrl+a', 'Delete'}
ALWAYS = os.getenv('YOUTUBE_STUDIO_REMOTE_ALWAYS', 'off').strip().lower() in ('on', '1', 'true', 'yes')


def logical_size():
    output = subprocess.run(['xdotool', 'getdisplaygeometry'], capture_output=True, text=True, timeout=10).stdout.split()
    return int(output[0]), int(output[1])


def shot(width=1280):
    import cv2
    import mss
    import numpy as np
    with mss.mss() as grabber:
        image = np.array(grabber.grab(grabber.monitors[1]))[:, :, :3]
    if image.shape[1] > width:
        factor = width / image.shape[1]
        image = cv2.resize(image, None, fx=factor, fy=factor, interpolation=cv2.INTER_AREA)
    ok, data = cv2.imencode('.jpg', image, [cv2.IMWRITE_JPEG_QUALITY, 70])
    if not ok:
        raise RuntimeError('Could not encode the screenshot')
    sys.stdout.buffer.write(data.tobytes())


def allowed():
    return ALWAYS or accounts.signin_open()


def main(args):
    if not args:
        print(__doc__, file=sys.stderr)
        return 2
    command = args[0]
    if command == 'shot':
        shot(max(320, min(2560, int(args[1]))) if len(args) > 1 else 1280)
        return 0
    if command == 'size':
        width, height = logical_size()
        print(json.dumps({'width': width, 'height': height}))
        return 0
    if not allowed():
        print('No sign-in is open; start one from YouTube accounts first.', file=sys.stderr)
        return 3
    if command == 'click' and len(args) == 3:
        fx, fy = float(args[1]), float(args[2])
        if not (0 <= fx <= 1 and 0 <= fy <= 1):
            return 2
        width, height = logical_size()
        subprocess.run(['xdotool', 'mousemove', '--sync', str(round(fx * (width - 1))), str(round(fy * (height - 1))), 'click', '1'],
                       capture_output=True, timeout=10)
        return 0
    if command == 'type':
        text = sys.stdin.read()[:500]
        subprocess.run(['xdotool', 'type', '--clearmodifiers', '--delay', '40', '--file', '-'],
                       input=text, text=True, capture_output=True, timeout=60)
        return 0
    if command == 'key' and len(args) == 2 and args[1] in KEYS:
        subprocess.run(['xdotool', 'key', '--clearmodifiers', args[1]], capture_output=True, timeout=10)
        return 0
    return 2


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
