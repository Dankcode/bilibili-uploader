import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildPrompt, fallbackBackoff, newFailures, parseUsageLimit, tick } from '../scripts/agent/watch_failed_jobs.mjs';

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

test('the prompt names the job, the tools, and the owner-only cases', () => {
  const prompt = buildPrompt({ id: 22, sourceId: 'bilibili', sourceInput: 'https://b23.tv/x', currentStep: 'uploader:youtube', updatedAt: 't', error: 'Upload attempt #31 was sent', consoleUrl: '/videos/v1' }, 'http://127.0.0.1:4455');
  for (const part of ['Job 22', 'get_job', 'retry_job once', 'NEEDS OWNER', 'http://127.0.0.1:4455/videos/v1']) assert.ok(prompt.includes(part), part);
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
