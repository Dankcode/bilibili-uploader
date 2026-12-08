import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { deleteStudioEntries, listStudioRuns, resolveStudioScreenshot } from '../src/lib/studio/runs.js';
import { screenshotHeadline, screenshotPaths, withoutScreenshotNote } from '../src/lib/text/screenshotLinks.js';

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'videops-studio-runs-'));
const root = path.join(work, 'studio-runs');
const lock = path.join(work, 'studio.lock');
const saved = { dir: process.env.YOUTUBE_STUDIO_RUN_DIR, lock: process.env.YOUTUBE_STUDIO_LOCK };
process.env.YOUTUBE_STUDIO_RUN_DIR = root;
process.env.YOUTUBE_STUDIO_LOCK = lock;
test.after(() => {
  fs.rmSync(work, { recursive: true, force: true });
  if (saved.dir === undefined) delete process.env.YOUTUBE_STUDIO_RUN_DIR; else process.env.YOUTUBE_STUDIO_RUN_DIR = saved.dir;
  if (saved.lock === undefined) delete process.env.YOUTUBE_STUDIO_LOCK; else process.env.YOUTUBE_STUDIO_LOCK = saved.lock;
});

function makeRun(name, files) {
  fs.mkdirSync(path.join(root, name), { recursive: true });
  for (const file of files) fs.writeFileSync(path.join(root, name, file), 'png');
}

const ERROR = 'YouTube Studio (open_studio): "dashboard_ready" was not found on screen within 150 s (screenshot: video-work/studio-runs/20261208-161345/missing-dashboard_ready.png)';

test('finds the screenshot path in uploader error text and strips it from the headline', () => {
  assert.deepEqual(screenshotPaths(ERROR), ['video-work/studio-runs/20261208-161345/missing-dashboard_ready.png']);
  assert.equal(withoutScreenshotNote(ERROR).endsWith('within 150 s'), true);
  assert.equal(screenshotHeadline(ERROR).includes('studio-runs'), false);
  assert.deepEqual(screenshotPaths('plain failure with no image'), []);
});

test('resolves error paths to files inside the runs folder only', () => {
  makeRun('20261208-161345', ['missing-dashboard_ready.png']);
  fs.writeFileSync(path.join(work, 'secret.png'), 'x');
  const expected = fs.realpathSync(path.join(root, '20261208-161345', 'missing-dashboard_ready.png'));
  assert.equal(resolveStudioScreenshot('video-work/studio-runs/20261208-161345/missing-dashboard_ready.png'), expected);
  assert.equal(resolveStudioScreenshot('20261208-161345/missing-dashboard_ready.png'), expected);
  assert.equal(resolveStudioScreenshot(path.join(root, '20261208-161345', 'missing-dashboard_ready.png')), expected);
  assert.equal(resolveStudioScreenshot(path.join(work, 'secret.png')), '');
  assert.equal(resolveStudioScreenshot('../secret.png'), '');
  assert.equal(resolveStudioScreenshot('20261208-161345/../../secret.png'), '');
  fs.writeFileSync(path.join(root, '20261208-161345', 'notes.txt'), 'x');
  assert.equal(resolveStudioScreenshot('20261208-161345/notes.txt'), '');
});

test('lists runs newest first with an outcome, and deletes runs and files', () => {
  makeRun('20261201-100000', ['upload-confirmed.png']);
  makeRun('20261205-100000', ['needs-human-open_studio.png', 'upload-confirmed.png']);
  const listing = listStudioRuns();
  assert.deepEqual(listing.runs.map((run) => run.name), ['20261208-161345', '20261205-100000', '20261201-100000']);
  assert.equal(listing.runs[0].outcome, 'failed');
  assert.equal(listing.runs[2].outcome, 'uploaded');

  const result = deleteStudioEntries({ runs: ['20261201-100000', '..', 'nope'], files: ['20261205-100000/upload-confirmed.png', '../x.png'] });
  assert.deepEqual(result.deleted.runs, ['20261201-100000']);
  assert.deepEqual(result.deleted.files, ['20261205-100000/upload-confirmed.png']);
  assert.equal(result.skipped.length, 3);
  assert.equal(fs.existsSync(path.join(work, 'secret.png')), true);

  deleteStudioEntries({ files: ['20261205-100000/needs-human-open_studio.png'] });
  assert.equal(fs.existsSync(path.join(root, '20261205-100000')), false, 'empty run folder is removed');
});

test('keeps the newest run while an upload holds the Studio lock', () => {
  fs.writeFileSync(lock, '123');
  try {
    const result = deleteStudioEntries({ olderThanDays: 0, runs: ['20261208-161345'] });
    assert.deepEqual(result.deleted.runs, []);
    assert.equal(result.skipped[0].reason, 'upload in progress');
  } finally {
    fs.rmSync(lock);
  }
  assert.deepEqual(deleteStudioEntries({ olderThanDays: 0 }).deleted.runs, ['20261208-161345']);
});

test('strips a screenshot note that a 280-character headline cut short', () => {
  assert.equal(withoutScreenshotNote('Upload failed (screenshot: video-work/studio-ru…'), 'Upload failed');
});

test('what the uploader learned can be listed and forgotten, and only its own images are served', async () => {
  const { forgetLearning, getLearning, learnedTemplateFile } = await import('../src/lib/studio/learning.js');
  const dir = path.join(work, 'learning');
  process.env.YOUTUBE_STUDIO_LEARN_DIR = dir;
  fs.mkdirSync(path.join(dir, 'templates'), { recursive: true });
  const image = path.join(dir, 'templates', 'next_button-1.png');
  fs.writeFileSync(image, 'png');
  fs.writeFileSync(path.join(dir, 'learned.json'), JSON.stringify({
    templates: { next_button: { file: image, count: 2 }, create_button: { file: path.join(work, 'secret.png') } },
    situations: { leave_page_prompt: { description: 'a "Leave page?" prompt', fix: 'restart_browser', seen: 3, fixed: 2, unfixed: 0 } },
    history: [],
  }));
  assert.equal(learnedTemplateFile('next_button'), fs.realpathSync(image));
  assert.equal(learnedTemplateFile('create_button'), '', 'files outside the learn folder are not served');
  assert.equal(getLearning().situations[0].fixed, 2);
  const after = forgetLearning({ template: 'next_button', situation: 'leave_page_prompt' });
  assert.deepEqual(after.forgotten, ['template next_button', 'situation leave_page_prompt']);
  assert.equal(fs.existsSync(image), false);
  delete process.env.YOUTUBE_STUDIO_LEARN_DIR;
});
