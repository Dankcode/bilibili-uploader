/**
 * The whole Studio edit path in a real Firefox against test/fixtures/fake-studio.mjs:
 * studio_edit.py takes the lock, starts the profile with its remote port, and
 * studio_edit_dom.mjs checks and edits the page. Skipped unless Firefox is
 * found (STUDIO_TEST_FIREFOX, or `firefox` on PATH). It closes every Firefox
 * of the user, so it only runs when STUDIO_TEST_FIREFOX is set explicitly.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';

const FIREFOX = process.env.STUDIO_TEST_FIREFOX || '';
const UC = `UC${'a'.repeat(22)}`;

test('Studio edit: checks channel, video and title in real Firefox, then saves and verifies', { skip: !FIREFOX && 'set STUDIO_TEST_FIREFOX to a Firefox binary', timeout: 300000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'videops-studio-ff-'));
  fs.mkdirSync(path.join(dir, 'night', 'profile'), { recursive: true });
  // Loopback only: no proxy for the fake Studio.
  fs.writeFileSync(path.join(dir, 'night', 'profile', 'user.js'), 'user_pref("network.proxy.type", 0);\n');
  fs.writeFileSync(path.join(dir, 'accounts.json'), JSON.stringify({ active: 'night', accounts: { night: { label: 'Night', status: 'ready', profileDir: path.join(dir, 'night', 'profile') } } }));
  const fake = spawn(process.execPath, ['test/fixtures/run-fake-studio.mjs', JSON.stringify({ channelId: UC, channelName: 'Night Kitchen', videos: { abcdefghijk: { title: 'Five knives', description: 'old' } } })]);
  const lines = readline.createInterface({ input: fake.stdout })[Symbol.asyncIterator]();
  const url = (await lines.next()).value;
  const fakeState = async (command = {}) => { fake.stdin.write(JSON.stringify(command)); return JSON.parse((await lines.next()).value); };
  const env = { ...process.env, YOUTUBE_STUDIO_ACCOUNTS_DIR: dir, YOUTUBE_STUDIO_URL: url, STUDIO_FIREFOX_BIN: FIREFOX, STUDIO_FIREFOX_EXTRA_ARGS: '--headless',
    STUDIO_EDIT_RELAUNCH: '0', STUDIO_EDIT_WAIT_MS: '8000', YOUTUBE_STUDIO_LOCK: path.join(dir, 'lock'), STUDIO_EDIT_SHOT_DIR: path.join(dir, 'shots') };
  const run = (payload) => new Promise((resolve) => {
    const child = spawn('python3', ['scripts/python/studio_edit.py', 'run'], { env });
    let out = ''; child.stdout.on('data', (chunk) => { out += chunk; });
    child.stdin.end(JSON.stringify(payload));
    child.on('close', () => resolve(JSON.parse(out.split('\n').find((line) => line.startsWith('STUDIO_RESULT ')).slice(14))));
  });
  const edit = (overrides) => ({ id: 1, remoteId: 'abcdefghijk', expectedChannelId: UC, expectedTitle: 'Five knives', description: 'New first line\n\nThird line', ...overrides });
  try {
    const identified = await run({ accountId: 'night', mode: 'identify' });
    assert.equal(identified.identity.channelId, UC);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'accounts.json'))).accounts.night.channelId, UC, 'the channel Studio showed is remembered');

    const wrong = await run({ accountId: 'night', edits: [edit({ expectedChannelId: `UC${'b'.repeat(22)}` }), edit({ id: 2, expectedTitle: 'Other' }), edit({ id: 3, remoteId: 'zzzzzzzzzzz' })] });
    assert.deepEqual(wrong.results.map((item) => item.code), ['CHANNEL_MISMATCH', 'TITLE_MISMATCH', 'VIDEO_NOT_FOUND']);
    assert.equal((await fakeState()).saves, 0, 'no mismatch ever saves');

    const done = await run({ accountId: 'night', edits: [edit()] });
    assert.equal(done.results[0].status, 'done');
    assert.deepEqual(done.results[0].checks.map((check) => check.name), ['channel', 'video', 'title', 'typed', 'saved', 'reloaded']);
    assert.equal((await fakeState()).videos.abcdefghijk.description, 'New first line\n\nThird line');

    await fakeState({ failSave: true });
    const failed = await run({ accountId: 'night', edits: [edit({ description: 'third' })] });
    assert.equal(failed.results[0].code, 'SAVE_FAILED');
    assert.equal(fs.existsSync(path.join(dir, 'lock')), false, 'the lock is released');
  } finally {
    fake.kill();
  }
});
