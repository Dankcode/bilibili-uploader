import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildPrompt, failureSignature, fallbackBackoff, localRule, newFailures, parseRule, parseUsageLimit, parseVerdict, saveStudioRule, tick } from '../scripts/agent/watch_failed_jobs.mjs';

// Built in local time so clock-time parsing is checked the same way in any time zone.
const now = new Date(2026, 11, 8, 10, 0, 0);

test('reads a relative reset from the Codex usage-limit message', () => {
  const hit = parseUsageLimit("You've hit your usage limit. Upgrade to Pro or try again in 2 days 3 hours 5 minutes.", now);
  assert.equal(hit.resetAt.getTime() - now.getTime(), ((2 * 24 + 3) * 60 + 5) * 60_000);
});

test('reads a clock-time reset and rolls it to tomorrow when it has passed', () => {
  const later = parseUsageLimit('Usage limit reached, try again at 3:42 PM.', now);
  assert.equal(later.resetAt.getHours(), 15);
  assert.equal(later.resetAt.getDate(), now.getDate());
  const earlier = parseUsageLimit('Usage limit reached, try again at 8 AM.', now);
  assert.equal(earlier.resetAt.getDate(), now.getDate() + 1);
});

test('reads Retry-After and full dates, and admits when it cannot tell', () => {
  assert.equal(parseUsageLimit('HTTP 429 Too Many Requests\nretry-after: 120', now).resetAt.getTime() - now.getTime(), 120_000);
  assert.equal(parseUsageLimit('usage limit; try again at Dec 9th, 2026 3:42 PM.', now).resetAt.getFullYear(), 2026);
  assert.deepEqual(parseUsageLimit('rate limited', now), { resetAt: null });
  assert.equal(parseUsageLimit('CLASS: TRANSIENT\nACTION: retried', now), null);
});

test('backoff without a reset time starts at 30 minutes, doubles, stops at 6 hours', () => {
  assert.equal(fallbackBackoff(0), 30 * 60_000);
  assert.equal(fallbackBackoff(30 * 60_000), 60 * 60_000);
  assert.equal(fallbackBackoff(5 * 3_600_000), 6 * 3_600_000);
});

test('a job is new until the agent has seen this exact failure', () => {
  const items = [{ id: 1, status: 'failed', updatedAt: 'a' }, { id: 2, status: 'failed', updatedAt: 'b' }];
  assert.deepEqual(newFailures(items, { 1: { updatedAt: 'a' }, 2: { updatedAt: 'old' } }).map((item) => item.id), [2]);
  assert.deepEqual(newFailures([{ id: 3, status: 'failed', updatedAt: 'c', fixableBy: 'owner' }], {}), []);
});

test('the prompt is self-contained: job, log, screenshot, classes, and no tool calls needed', () => {
  const job = { id: 22, sourceId: 'bilibili', sourceInput: 'https://b23.tv/x', currentStep: 'uploader:youtube', updatedAt: 't', error: 'YouTube Studio (open_studio): "dashboard_ready" was not found (screenshot: video-work/studio-runs/1/missing-dashboard_ready.png)', consoleUrl: '/videos/v1' };
  const prompt = buildPrompt(job, 'http://127.0.0.1:4455', { jobs: [job, { id: 23 }], logTail: 'Step started' });
  for (const part of ['Job 22', '22, 23', 'NO tool calls', 'Step started', 'missing-dashboard_ready.png', 'NEEDS OWNER', 'FIX:', 'http://127.0.0.1:4455/videos/v1']) assert.ok(prompt.includes(part), part);
});

test('a failure signature ignores paths, numbers and ids but keeps the screen name', () => {
  const a = failureSignature({ currentStep: 'uploader:youtube', error: 'YouTube Studio (open_studio): "dashboard_ready" was not found on screen within 150 s (screenshot: video-work/studio-runs/20261208-161345/missing-dashboard_ready.png)' });
  const b = failureSignature({ currentStep: 'uploader:youtube', error: 'YouTube Studio (open_studio): "dashboard_ready" was not found on screen within 90 s (screenshot: video-work/studio-runs/20261209-090000/missing-dashboard_ready.png)' });
  const c = failureSignature({ currentStep: 'uploader:youtube', error: 'YouTube Studio (open_upload_dialog): "upload_videos_item" was not found on screen within 45 s' });
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.ok(a.includes('dashboard_ready'));
});

test('local rules: pre-send Studio screen failures and network errors, but not after a browser restart', () => {
  assert.equal(localRule({ error: 'YouTube Studio (open_upload_dialog): "upload_videos_item" was not found on screen within 45 s' })?.id, 'studio-screen');
  assert.equal(localRule({ error: 'YouTube Studio (open_studio): x (after 1 browser restart)' }), null);
  assert.equal(localRule({ error: 'YouTube Studio (details): The browser field does not match' }), null);
  assert.equal(localRule({ error: 'fetch failed: ECONNRESET' })?.id, 'network');
});

test('reads the verdict lines', () => {
  assert.deepEqual(parseVerdict('blah\nCLASS: code bug\nCAUSE: c\nFIX: f\nOWNER: o'), { class: 'CODE BUG', cause: 'c', fix: 'f', owner: 'o', rule: null });
  assert.equal(parseVerdict('no answer'), null);
});

function fakeAgent(directory, output, code = 0) {
  const script = path.join(directory, 'agent.mjs');
  fs.writeFileSync(script, `process.stdout.write(${JSON.stringify(output)}); process.exit(${code});`);
  return JSON.stringify([process.execPath, script, '{prompt}']);
}

async function withApi(items, run) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ items, nextCursor: null }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  try { return await run(); } finally { globalThis.fetch = realFetch; }
}

test('out of usage: the job stays unhandled and the watcher sleeps until the reset', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-'));
  const env = { VIDEO_WATCH_STATE_DIR: directory, VIDEO_WATCH_AGENT_CMD: fakeAgent(directory, "You've hit your usage limit. Try again in 3 hours.", 1) };
  const items = [{ id: 7, status: 'failed', updatedAt: 'u1', currentStep: 'uploader:youtube', error: 'x' }];
  const first = await withApi(items, () => tick({ env, log: () => {} }));
  assert.equal(first.paused, true);
  assert.equal(first.state.handled[7], undefined);
  const waiting = await withApi(items, () => tick({ env, log: () => {} }));
  assert.equal(waiting.waited, true);
  // Usage is back: the same job is handed over first.
  const state = JSON.parse(fs.readFileSync(path.join(directory, 'state.json'), 'utf8'));
  fs.writeFileSync(path.join(directory, 'state.json'), JSON.stringify({ ...state, pausedUntil: '2000-01-01T00:00:00Z' }));
  const resumedEnv = { ...env, VIDEO_WATCH_AGENT_CMD: fakeAgent(directory, 'CLASS: TRANSIENT\nACTION: retried\nCAUSE: x\nOWNER: nothing\n') };
  const resumed = await withApi(items, () => tick({ env: resumedEnv, log: () => {} }));
  assert.equal(resumed.handled, 1);
  assert.equal(resumed.state.handled[7].updatedAt, 'u1');
  assert.equal(resumed.state.pausedUntil, '');
});

test('an answer that mentions a rate limit is a finished answer, not a usage stop', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-'));
  const env = { VIDEO_WATCH_STATE_DIR: directory, VIDEO_WATCH_AGENT_CMD: fakeAgent(directory, 'CLASS: TRANSIENT\nACTION: retried\nCAUSE: YouTube returned 429 rate limit\nOWNER: nothing\n') };
  const result = await withApi([{ id: 8, status: 'failed', updatedAt: 'u', currentStep: 's', error: '' }], () => tick({ env, log: () => {} }));
  assert.equal(result.handled, 1);
});

function countingAgent(directory, output) {
  const script = path.join(directory, 'agent.mjs');
  const counter = path.join(directory, 'calls.txt');
  fs.writeFileSync(script, `require('fs').appendFileSync(${JSON.stringify(counter)}, 'x'); process.stdout.write(${JSON.stringify(output)});`.replace("require('fs')", "(await import('node:fs')).default"));
  return { cmd: JSON.stringify([process.execPath, script, '{prompt}']), calls: () => { try { return fs.readFileSync(counter, 'utf8').length; } catch { return 0; } } };
}

async function withServer(items, run) {
  const realFetch = globalThis.fetch;
  const retries = [];
  globalThis.fetch = async (url, options = {}) => {
    const href = String(url);
    if (href.includes('/retry-job')) { retries.push(JSON.parse(options.body).jobId); return Response.json({ id: 1, status: 'queued' }); }
    if (href.includes('/resource')) return Response.json({ log: 'uploader:youtube\nStep started\nfailed here' });
    return Response.json({ items, nextCursor: null });
  };
  try { return { result: await run(), retries }; } finally { globalThis.fetch = realFetch; }
}

const studioError = (seconds) => `YouTube Studio (open_studio): "dashboard_ready" was not found on screen within ${seconds} s (after 1 browser restart)`;

test('the same failure on several jobs costs one agent call, and the watcher retries them itself', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-'));
  const agent = countingAgent(directory, 'CLASS: TRANSIENT\nCAUSE: dashboard slow\nFIX: none\nOWNER: nothing\n');
  const env = { VIDEO_WATCH_STATE_DIR: directory, VIDEO_WATCH_AGENT_CMD: agent.cmd };
  const items = [1, 2, 3].map((id) => ({ id, status: 'failed', updatedAt: `u${id}`, currentStep: 'uploader:youtube', error: studioError(150 + id) }));
  const { result, retries } = await withServer(items, () => tick({ env, log: () => {} }));
  assert.equal(agent.calls(), 1);
  assert.equal(result.handled, 3);
  assert.deepEqual(retries, [1, 2, 3]);
});

test('a remembered verdict answers the same failure later without an agent call', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-'));
  const agent = countingAgent(directory, 'CLASS: CODE BUG\nCAUSE: template outdated\nFIX: recapture dashboard_ready\nOWNER: Recalibrate\n');
  const env = { VIDEO_WATCH_STATE_DIR: directory, VIDEO_WATCH_AGENT_CMD: agent.cmd };
  await withServer([{ id: 1, status: 'failed', updatedAt: 'a', currentStep: 'uploader:youtube', error: studioError(150) }], () => tick({ env, log: () => {} }));
  const { result, retries } = await withServer([{ id: 2, status: 'failed', updatedAt: 'b', currentStep: 'uploader:youtube', error: studioError(90) }], () => tick({ env, log: () => {} }));
  assert.equal(agent.calls(), 1);
  assert.equal(result.handled, 1);
  assert.deepEqual(retries, []);
  assert.match(result.state.handled[2].source, /remembered verdict/);
});

test('rule-matched failures are retried with no agent call, once; a repeat goes to the agent', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-'));
  const agent = countingAgent(directory, 'CLASS: NEEDS OWNER\nCAUSE: dialog\nFIX: none\nOWNER: close it\n');
  const env = { VIDEO_WATCH_STATE_DIR: directory, VIDEO_WATCH_AGENT_CMD: agent.cmd };
  const error = 'YouTube Studio (open_upload_dialog): "upload_videos_item" was not found on screen within 45 s';
  const first = await withServer([{ id: 5, status: 'failed', updatedAt: 'a', currentStep: 'uploader:youtube', error }], () => tick({ env, log: () => {} }));
  assert.equal(agent.calls(), 0);
  assert.deepEqual(first.retries, [5]);
  const second = await withServer([{ id: 5, status: 'failed', updatedAt: 'b', currentStep: 'uploader:youtube', error }], () => tick({ env, log: () => {} }));
  assert.equal(agent.calls(), 1);
  assert.deepEqual(second.retries, []);
});

test('a Hermes rule for an unknown screen is checked, then saved for the uploader', () => {
  assert.deepEqual(parseRule('cookie_banner | before you continue to youtube | dismiss_popup'), { id: 'cookie_banner', pattern: 'before you continue to youtube', fix: 'dismiss_popup' });
  assert.equal(parseRule('x | a | dismiss_popup'), null, 'id too short, pattern too short');
  assert.equal(parseRule('anything_goes | .* | restart_browser'), null, 'matches every screen');
  assert.equal(parseRule('bad_fix | some prompt text | rm_rf'), null);
  assert.equal(parseRule('bad_regex | (unclosed | defer'), null);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-rule-'));
  saveStudioRule({ id: 'cookie_banner', pattern: 'before you continue to youtube', fix: 'dismiss_popup' }, { YOUTUBE_STUDIO_LEARN_DIR: directory });
  const saved = JSON.parse(fs.readFileSync(path.join(directory, 'learned.json'), 'utf8'));
  assert.equal(saved.rules.cookie_banner.fix, 'dismiss_popup');
  assert.equal(saved.rules.cookie_banner.source, 'hermes');
});
