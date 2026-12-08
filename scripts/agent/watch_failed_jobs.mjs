#!/usr/bin/env node
// Failed-job watcher: hands each new pipeline failure to Hermes, which
// diagnoses it through the VideoOps MCP server (scripts/mcp/server.mjs) and
// retries it when the failure is transient.
//
// Polling is plain HTTP against /api/agent/v1 and costs no model tokens. Only a
// new failure wakes the agent. When the agent's provider says its usage is
// spent, the watcher records when it resets and stays quiet until then, so a
// systemd timer can fire every few minutes without wasting anything.
//
// Agents stay bounded by the server: retry_job refuses past the attempt cap and
// while an upload receipt is unsettled. Those cases come back as "needs the
// owner" and are reported, never forced.
//
//   node scripts/agent/watch_failed_jobs.mjs            one tick (what the timer runs)
//   node scripts/agent/watch_failed_jobs.mjs --status   print the saved state
//   node scripts/agent/watch_failed_jobs.mjs --dry-run  show what would be sent, run nothing
//   node scripts/agent/watch_failed_jobs.mjs --mark-seen  record today's failures as handled (skip the backlog)
//
// Environment (see docs/AGENT-WATCH.md):
//   VIDEO_AGENT_BASE_URL      app origin (default http://127.0.0.1:4455)
//   VIDEO_AGENT_TOKEN         optional bearer for the agent API
//   VIDEO_WATCH_AGENT_CMD     agent command, JSON array; "{prompt}" is replaced
//                             (default ["hermes","chat","-q","{prompt}"])
//   VIDEO_WATCH_STATE_DIR     state and reports (default video-work/agent-watch)
//   VIDEO_WATCH_MAX_PER_TICK  jobs handed to the agent per tick (default 2)
//   VIDEO_WATCH_AGENT_TIMEOUT_MS  per-job agent time limit (default 900000)
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const UNIT_MS = { second: 1000, sec: 1000, minute: MINUTE, min: MINUTE, hour: HOUR, hr: HOUR, day: 24 * HOUR };

/**
 * Did the agent stop because its provider is out of usage? Returns
 * { resetAt: Date|null } when it did, null otherwise. Reads the wording the
 * Codex/OpenAI route uses ("You've hit your usage limit … try again at 3:42 PM",
 * "try again in 2 days 4 hours") and generic 429 / Retry-After text.
 */
export function parseUsageLimit(text, now = new Date()) {
  const output = String(text || '');
  const limited = /usage limit|usage_limit|rate.?limit(ed)?|quota (exceeded|exhausted)|insufficient_quota|too many requests|\b429\b|out of (credits|tokens)|limit (has been )?reached/i.test(output);
  if (!limited) return null;
  const relative = output.match(/(?:try again|retry|resets?)\s+(?:after|in)\s+((?:\d+(?:\.\d+)?\s*(?:days?|hours?|hrs?|minutes?|mins?|seconds?|secs?)[\s,and]*)+)/i);
  if (relative) {
    let ms = 0;
    for (const [, amount, unit] of relative[1].matchAll(/(\d+(?:\.\d+)?)\s*(day|hour|hr|minute|min|second|sec)s?/gi)) ms += Number(amount) * UNIT_MS[unit.toLowerCase()];
    if (ms > 0) return { resetAt: new Date(now.getTime() + ms) };
  }
  const retryAfter = output.match(/retry-after:?\s*(\d+)/i);
  if (retryAfter) return { resetAt: new Date(now.getTime() + Number(retryAfter[1]) * 1000) };
  const absolute = output.match(/(?:try again|resets?)\s+(?:at|on)\s+([^.\n]+?)(?:\.|\n|$)/i);
  if (absolute) {
    const phrase = absolute[1].replace(/(\d)(st|nd|rd|th)\b/g, '$1').trim();
    const full = new Date(phrase);
    if (!Number.isNaN(full.getTime()) && full > now) return { resetAt: full };
    const clock = phrase.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i);
    if (clock) {
      let hours = Number(clock[1]) % 12;
      if (clock[3]?.toLowerCase() === 'pm') hours += 12;
      if (!clock[3] && Number(clock[1]) === 12) hours = 12;
      const at = new Date(now);
      at.setHours(hours, Number(clock[2] || 0), 0, 0);
      if (at <= now) at.setDate(at.getDate() + 1);
      return { resetAt: at };
    }
  }
  return { resetAt: null };
}

/** When to try again after a usage stop with no readable reset time: 30 min, doubling, at most 6 h. */
export function fallbackBackoff(previousMs = 0) {
  return Math.min(6 * HOUR, Math.max(30 * MINUTE, previousMs * 2));
}

/**
 * Failed jobs the agent has not seen in their current failed state. Failures
 * the app marks fixableBy 'owner' (a sign-in, an unconfirmed upload, no
 * retries left) are skipped: only the person can clear them, so they would
 * only spend tokens.
 */
export function newFailures(items, handled = {}) {
  return items.filter((item) => item.status === 'failed' && item.fixableBy !== 'owner' && handled[item.id]?.updatedAt !== item.updatedAt);
}

export function buildPrompt(job, baseUrl) {
  return [
    `A VideoOps pipeline job failed. Diagnose it with the "videops" MCP tools and fix it if it is safe to.`,
    '',
    `Job ${job.id}: ${job.sourceId} ${job.sourceInput}`,
    `Failed at: ${job.currentStep || 'unknown step'} (updated ${job.updatedAt})`,
    `Error: ${String(job.error || '').slice(0, 600)}`,
    `Console: ${new URL(job.consoleUrl || `/`, baseUrl).href}`,
    '',
    'Steps:',
    '1. Call get_job for this job, and read the videops://job/{id}/log resource for the failed step. Use check_preconditions if the failure looks like a missing connection or login.',
    '2. Classify the failure:',
    '   - TRANSIENT: network or timeout errors, an editor/MCP connection drop, a worker interruption, a Studio screen element that did not appear in time, a budget that has since reset.',
    '   - NEEDS OWNER: an upload that was sent but never confirmed, the retry limit reached, the browser signed into the wrong channel, a missing login or credential, invalid source, a deleted video, anything that already published.',
    '   - CODE BUG: a stack trace or an error that will repeat identically.',
    '3. Only for TRANSIENT: call retry_job once. If retry_job refuses (PRECONDITION_FAILED), treat it as NEEDS OWNER. Never call retry_job twice for the same failure, never cancel or delete anything.',
    '4. Reply with exactly these lines and nothing else:',
    '   CLASS: TRANSIENT | NEEDS OWNER | CODE BUG',
    '   ACTION: what you did (e.g. "retried", "none")',
    '   CAUSE: one sentence on what went wrong, quoting the key log line',
    '   OWNER: if NEEDS OWNER or CODE BUG, the exact thing Leon should do in the console; otherwise "nothing"',
    '5. If you can message Leon, send him those four lines when the class is NEEDS OWNER or CODE BUG.',
  ].join('\n');
}

function readState(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { handled: {}, pausedUntil: '', pauseReason: '', backoffMs: 0 }; }
}
function writeState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
}

async function listFailed(baseUrl, token) {
  const items = [];
  let cursor = '';
  for (let page = 0; page < 20; page += 1) {
    const url = new URL('/api/agent/v1/work', baseUrl);
    url.searchParams.set('state', 'failed');
    url.searchParams.set('limit', '25');
    if (cursor) url.searchParams.set('cursor', cursor);
    const response = await fetch(url, { headers: token ? { Authorization: `Bearer ${token}` } : {}, signal: AbortSignal.timeout(30_000) });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`list_work failed (${response.status}): ${body?.error?.message || 'no body'}`);
    items.push(...(body.items || []));
    if (!body.nextCursor) break;
    cursor = body.nextCursor;
  }
  return items;
}

function runAgent(command, prompt, timeoutMs) {
  const argv = command.map((part) => (part === '{prompt}' ? prompt : part));
  return new Promise((resolve) => {
    const child = spawn(argv[0], argv.slice(1), { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    let output = '';
    const append = (chunk) => { output = (output + chunk).slice(-200_000); };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    const timer = setTimeout(() => { output += '\n[watcher] agent timed out'; child.kill('SIGTERM'); }, timeoutMs);
    child.on('error', (error) => { clearTimeout(timer); resolve({ code: -1, output: `${output}\n[watcher] could not start agent: ${error.message}` }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, output }); });
  });
}

export async function tick({ env = process.env, now = new Date(), log = console.log, dryRun = false, markSeen = false } = {}) {
  const baseUrl = env.VIDEO_AGENT_BASE_URL || 'http://127.0.0.1:4455';
  const stateDir = path.resolve(env.VIDEO_WATCH_STATE_DIR || 'video-work/agent-watch');
  const stateFile = path.join(stateDir, 'state.json');
  const command = env.VIDEO_WATCH_AGENT_CMD ? JSON.parse(env.VIDEO_WATCH_AGENT_CMD) : ['hermes', 'chat', '-q', '{prompt}'];
  const perTick = Math.max(1, Number(env.VIDEO_WATCH_MAX_PER_TICK) || 2);
  const timeoutMs = Math.max(MINUTE, Number(env.VIDEO_WATCH_AGENT_TIMEOUT_MS) || 15 * MINUTE);
  const state = readState(stateFile);

  if (state.pausedUntil && new Date(state.pausedUntil) > now) {
    log(`Agent out of usage; waiting until ${state.pausedUntil} (${state.pauseReason}).`);
    return { waited: true, state };
  }
  const failures = newFailures(await listFailed(baseUrl, env.VIDEO_AGENT_TOKEN || ''), state.handled);
  if (!failures.length) { log('No new failed jobs.'); return { handled: 0, state }; }
  if (markSeen) {
    for (const job of failures) state.handled[job.id] = { updatedAt: job.updatedAt, at: new Date().toISOString(), exitCode: null, report: 'marked seen without the agent' };
    writeState(stateFile, state);
    log(`Marked ${failures.length} existing failure(s) as seen: ${failures.map((job) => job.id).join(', ')}.`);
    return { handled: 0, marked: failures.length, state };
  }

  let handledCount = 0;
  for (const job of failures.slice(0, perTick)) {
    const prompt = buildPrompt(job, baseUrl);
    if (dryRun) { log(`--- would send job ${job.id} ---\n${prompt}`); continue; }
    log(`Handing job ${job.id} (${job.currentStep}) to the agent.`);
    const result = await runAgent(command, prompt, timeoutMs);
    const limit = parseUsageLimit(result.output, new Date());
    // A finished answer always has a CLASS line; usage-limit wording without one
    // means the agent never got to work, whatever its exit code.
    if (limit && !/^\s*CLASS:/m.test(result.output)) {
      const backoffMs = limit.resetAt ? 0 : fallbackBackoff(state.backoffMs);
      const resetAt = limit.resetAt || new Date(Date.now() + backoffMs);
      // Leave the job unhandled: it is picked up first once usage resets.
      Object.assign(state, { pausedUntil: resetAt.toISOString(), pauseReason: `usage limit while handling job ${job.id}`, backoffMs });
      writeState(stateFile, state);
      log(`Agent is out of usage. Job ${job.id} waits until ${state.pausedUntil}.`);
      return { paused: true, state };
    }
    const reportDir = path.join(stateDir, 'reports');
    fs.mkdirSync(reportDir, { recursive: true, mode: 0o700 });
    const reportFile = path.join(reportDir, `job-${job.id}-${new Date().toISOString().replace(/[:.]/g, '-')}.md`);
    fs.writeFileSync(reportFile, `# Job ${job.id}\n\nExit code: ${result.code}\n\n## Prompt\n\n${prompt}\n\n## Agent output\n\n${result.output.slice(-20_000)}\n`, { mode: 0o600 });
    state.handled[job.id] = { updatedAt: job.updatedAt, at: new Date().toISOString(), exitCode: result.code, report: reportFile };
    Object.assign(state, { pausedUntil: '', pauseReason: '', backoffMs: 0 });
    writeState(stateFile, state);
    handledCount += 1;
    log(`Job ${job.id}: agent exited ${result.code}; report at ${reportFile}`);
  }
  return { handled: handledCount, state };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const args = new Set(process.argv.slice(2));
  if (args.has('--status')) {
    const file = path.join(path.resolve(process.env.VIDEO_WATCH_STATE_DIR || 'video-work/agent-watch'), 'state.json');
    console.log(JSON.stringify(readState(file), null, 2));
  } else {
    tick({ dryRun: args.has('--dry-run'), markSeen: args.has('--mark-seen') }).catch((error) => { console.error(`watch_failed_jobs: ${error.message}`); process.exitCode = 1; });
  }
}
