#!/usr/bin/env node
// Failed-job watcher: decides what to do about each new pipeline failure while
// spending as few calls to Hermes's model provider as possible.
//
// For each new failure, cheapest first:
//   1. Local rules (0 calls): network/timeouts and Studio screens that were not
//      ready before the file was chosen are retried by the watcher itself.
//   2. Remembered verdicts (0 calls): failures are reduced to a signature
//      (step + error with paths, numbers and ids removed). Once Hermes has
//      classified a signature, the same failure again reuses that verdict.
//   3. Hermes (1 call per new signature): one self-contained prompt with the
//      error, the step log tail, the screenshots and what was already tried,
//      covering every job that failed the same way. Hermes answers without
//      tool calls; the watcher performs any retry itself over HTTP.
//
// Polling, log reads and retries are plain HTTP against /api/agent/v1 and cost
// no tokens. When the provider says its usage is spent, the watcher records
// when it resets and stays quiet until then.
//
// Retries stay bounded: at most VIDEO_WATCH_MAX_AUTO_RETRIES per job from the
// watcher, and the server still refuses past the attempt cap and while an
// upload receipt is unsettled. Those come back as "needs the owner".
//
//   node scripts/agent/watch_failed_jobs.mjs            one tick (what the timer runs)
//   node scripts/agent/watch_failed_jobs.mjs --status   print the saved state
//   node scripts/agent/watch_failed_jobs.mjs --dry-run  show what would be done, change nothing
//   node scripts/agent/watch_failed_jobs.mjs --mark-seen  record today's failures as handled (skip the backlog)
//   node scripts/agent/watch_failed_jobs.mjs --forget-verdicts  drop remembered verdicts
//
// Environment (see docs/AGENT-WATCH.md):
//   VIDEO_AGENT_BASE_URL      app origin (default http://127.0.0.1:4455)
//   VIDEO_AGENT_TOKEN         optional bearer for the agent API
//   VIDEO_WATCH_AGENT_CMD     agent command, JSON array; "{prompt}" is replaced
//                             (default ["hermes","chat","-q","{prompt}"])
//   VIDEO_WATCH_STATE_DIR     state and reports (default video-work/agent-watch)
//   VIDEO_WATCH_MAX_PER_TICK  agent calls per tick (default 2)
//   VIDEO_WATCH_AGENT_TIMEOUT_MS  per-call agent time limit (default 900000)
//   VIDEO_WATCH_MAX_AUTO_RETRIES  watcher retries per job (default 1)
//   VIDEO_WATCH_VERDICT_TTL_HOURS how long a verdict is reused (default 168)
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

/**
 * What makes two failures "the same": the step and the error with paths,
 * URLs, ids, numbers and the screenshot note removed. Template names such as
 * dashboard_ready stay, because they say which screen was wrong.
 */
export function failureSignature(job) {
  const error = String(job.error || '')
    .replace(/\s*\(screenshots?:[^)]*\)?/gi, '')
    .replace(/https?:\/\/\S+/g, '<url>')
    .replace(/(?:[\w.-]*\/[\w.@-]+){2,}/g, '<path>')
    .replace(/\b[0-9a-f]{8,}\b/gi, '<id>')
    .replace(/\d+(?:\.\d+)?/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
  return `${String(job.currentStep || 'unknown').split(':').slice(0, 2).join(':')} | ${error}`;
}

/** Failures the watcher retries without asking anyone. */
export const LOCAL_RULES = [
  {
    id: 'network',
    test: (job) => /ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|socket hang up|network (?:error|is unreachable)|fetch failed|\b50[234]\b/i.test(job.error || ''),
    cause: 'A network or upstream-service error; these usually pass on a retry.',
  },
  {
    // The uploader restarts the browser itself once; a failure that says it
    // already did is not simple, and goes to Hermes.
    id: 'studio-screen',
    test: (job) => /^YouTube Studio \((?:open_studio|open_upload_dialog|choose_file)\):/.test(job.error || '') && !/browser restart/.test(job.error || ''),
    cause: 'The Studio screen was not in the expected state before the file was chosen; nothing was sent, so running again is safe.',
  },
];

export function localRule(job) {
  return LOCAL_RULES.find((rule) => rule.test(job)) || null;
}

function screenshotPaths(text) {
  return [...new Set(String(text || '').match(/[^\s()'"<>]*[\\/][^\s()'"<>]+\.(?:png|jpe?g|webp)/gi) || [])];
}

/**
 * One prompt for every job that failed the same way. Self-contained, so the
 * agent can answer in a single model call; it never acts, the watcher does.
 */
export function buildPrompt(job, baseUrl, { jobs = [job], logTail = '', autoRetries = 0 } = {}) {
  const shots = screenshotPaths(`${job.error}\n${logTail}`).slice(-4);
  return [
    'VideoOps failure triage. Everything you need is below: answer from it with NO tool calls.',
    'Only if the text truly cannot decide it, you may make ONE get_job call. Do not retry, cancel or change anything; the watcher acts on your answer.',
    '',
    `Jobs failing this way: ${jobs.map((item) => item.id).join(', ')}`,
    `Job ${job.id}: ${job.sourceId || ''} ${job.sourceInput || ''}`.trim(),
    `Failed at: ${job.currentStep || 'unknown step'} (updated ${job.updatedAt})`,
    `Error: ${String(job.error || '').slice(0, 600)}`,
    `Already tried: ${autoRetries} watcher retr${autoRetries === 1 ? 'y' : 'ies'}${/browser restart/.test(job.error || '') ? '; the uploader restarted the browser and ran again' : ''}.`,
    shots.length ? `Screenshots on the upload machine (open one only if the text cannot tell you): ${shots.join(', ')}` : '',
    `Console: ${new URL(job.consoleUrl || '/', baseUrl).href}`,
    '',
    logTail ? `Step log (tail):\n${logTail}` : 'Step log: not available.',
    '',
    'Classes:',
    '- TRANSIENT: running again should work (network, timeout, a worker interruption, a screen or editor that was not ready, a budget that has reset).',
    '- NEEDS OWNER: only Leon can clear it (an upload sent but never confirmed, retry limit, wrong channel, missing login or credential, invalid or deleted source, anything already published).',
    '- CODE BUG: it will fail the same way every time until code or config changes.',
    '',
    'Reply with exactly these lines and nothing else:',
    'CLASS: TRANSIENT | NEEDS OWNER | CODE BUG',
    'CAUSE: one sentence, quoting the key log line',
    'FIX: for CODE BUG the concrete change (file and what to change); otherwise "none"',
    'OWNER: the exact thing Leon should do in the console, or "nothing"',
    ...(/Screen not recognised/i.test(logTail) ? [
      'The log shows a screen the uploader did not recognise. Add one more line so it handles that screen itself next time:',
      'RULE: <snake_case_id> | <regex matching the lowercase screen text> | <dismiss_popup | open_studio_tab | restart_browser | wait_for_human | defer>',
      'Pick dismiss_popup only when the screen has its own Cancel / Not now / Close button; restart_browser only before a file is sent.',
    ] : []),
  ].filter((line) => line !== null).join('\n');
}

export function parseVerdict(output) {
  const line = (key) => String(output || '').match(new RegExp(`^\\s*${key}:\\s*(.+)$`, 'mi'))?.[1]?.trim() || '';
  const raw = line('CLASS').toUpperCase();
  const cls = ['TRANSIENT', 'NEEDS OWNER', 'CODE BUG'].find((name) => raw.startsWith(name)) || '';
  return cls ? { class: cls, cause: line('CAUSE'), fix: line('FIX'), owner: line('OWNER'), rule: parseRule(line('RULE')) } : null;
}

const RULE_FIXES = new Set(['dismiss_popup', 'open_studio_tab', 'restart_browser', 'wait_for_human', 'defer']);

/** "id | pattern | fix" → { id, pattern, fix }, or null when anything is off. */
export function parseRule(text) {
  const parts = String(text || '').split('|').map((part) => part.trim());
  if (parts.length !== 3) return null;
  const [id, pattern, fix] = parts;
  if (!/^[a-z][a-z0-9_]{2,40}$/.test(id) || !RULE_FIXES.has(fix) || pattern.length < 4 || pattern.length > 200) return null;
  try { new RegExp(pattern); } catch { return null; }
  // A pattern that matches almost anything would hijack every screen.
  if (new RegExp(pattern).test('') || new RegExp(pattern).test('channel dashboard upload videos create')) return null;
  return { id, pattern, fix };
}

/** Save a Hermes rule into the Studio uploader's learning store. */
export function saveStudioRule(rule, env = process.env) {
  const dir = path.resolve(env.YOUTUBE_STUDIO_LEARN_DIR || 'video-work/studio-learning');
  const file = path.join(dir, 'learned.json');
  let data = {};
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* new store */ }
  data.rules ||= {};
  data.rules[rule.id] = { pattern: rule.pattern, fix: rule.fix, description: rule.id.replace(/_/g, ' '), source: 'hermes', addedAt: new Date().toISOString() };
  data.history = [...(data.history || []), { at: new Date().toISOString(), kind: 'rule_added', rule: rule.id, source: 'hermes' }].slice(-300);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(data, null, 2));
  fs.renameSync(`${file}.tmp`, file);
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

function authHeaders(token, extra = {}) {
  return { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...extra };
}

async function readLogTail(baseUrl, token, jobId, lines = 40) {
  try {
    const url = new URL('/api/agent/v1/resource', baseUrl);
    url.searchParams.set('uri', `videops://job/${jobId}/log`);
    const response = await fetch(url, { headers: authHeaders(token), signal: AbortSignal.timeout(30_000) });
    const body = await response.json().catch(() => ({}));
    return String(body?.log || '').split('\n').filter(Boolean).slice(-lines).join('\n').slice(-6000);
  } catch { return ''; }
}

/** Retry over HTTP (no tokens). Returns { ok, message }. */
async function retryJob(baseUrl, token, job) {
  try {
    const response = await fetch(new URL('/api/agent/v1/retry-job', baseUrl), {
      method: 'POST',
      headers: authHeaders(token, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ jobId: job.id, ifMatch: job.updatedAt, idempotencyKey: `watch-${job.id}-${job.updatedAt}` }),
      signal: AbortSignal.timeout(30_000),
    });
    const body = await response.json().catch(() => ({}));
    return response.ok ? { ok: true, message: 'retried by the watcher' } : { ok: false, message: `retry refused: ${body?.error?.message || response.status}` };
  } catch (error) {
    return { ok: false, message: `retry failed: ${error.message}` };
  }
}

export async function tick({ env = process.env, now = new Date(), log = console.log, dryRun = false, markSeen = false } = {}) {
  const baseUrl = env.VIDEO_AGENT_BASE_URL || 'http://127.0.0.1:4455';
  const token = env.VIDEO_AGENT_TOKEN || '';
  const stateDir = path.resolve(env.VIDEO_WATCH_STATE_DIR || 'video-work/agent-watch');
  const stateFile = path.join(stateDir, 'state.json');
  const command = env.VIDEO_WATCH_AGENT_CMD ? JSON.parse(env.VIDEO_WATCH_AGENT_CMD) : ['hermes', 'chat', '-q', '{prompt}'];
  const perTick = Math.max(1, Number(env.VIDEO_WATCH_MAX_PER_TICK) || 2);
  const timeoutMs = Math.max(MINUTE, Number(env.VIDEO_WATCH_AGENT_TIMEOUT_MS) || 15 * MINUTE);
  const maxAutoRetries = Math.max(0, Number(env.VIDEO_WATCH_MAX_AUTO_RETRIES ?? 1));
  const verdictTtlMs = Math.max(1, Number(env.VIDEO_WATCH_VERDICT_TTL_HOURS) || 168) * HOUR;
  const state = readState(stateFile);
  state.handled ||= {};
  state.verdicts ||= {};
  state.autoRetries ||= {};
  state.calls ||= { agent: 0, saved: 0 };

  const failures = newFailures(await listFailed(baseUrl, token), state.handled);
  if (!failures.length) { log('No new failed jobs.'); return { handled: 0, state }; }
  if (markSeen) {
    for (const job of failures) state.handled[job.id] = { updatedAt: job.updatedAt, at: new Date().toISOString(), exitCode: null, report: 'marked seen without the agent' };
    writeState(stateFile, state);
    log(`Marked ${failures.length} existing failure(s) as seen: ${failures.map((job) => job.id).join(', ')}.`);
    return { handled: 0, marked: failures.length, state };
  }

  const reportDir = path.join(stateDir, 'reports');
  const record = (job, verdict, action, source, prompt = '', output = '') => {
    fs.mkdirSync(reportDir, { recursive: true, mode: 0o700 });
    const reportFile = path.join(reportDir, `job-${job.id}-${new Date().toISOString().replace(/[:.]/g, '-')}.md`);
    const lines = `CLASS: ${verdict.class}\nACTION: ${action}\nCAUSE: ${verdict.cause || ''}\nOWNER: ${verdict.owner || 'nothing'}${verdict.fix && verdict.fix !== 'none' ? `\nFIX: ${verdict.fix}` : ''}`;
    fs.writeFileSync(reportFile, `# Job ${job.id}\n\nDecided by: ${source}\nSignature: ${failureSignature(job)}\n${prompt ? `\n## Prompt\n\n${prompt}\n` : ''}${output ? `\n## Raw agent output\n\n${output.slice(-20_000)}\n` : ''}\n## Agent output\n\n${lines}\n`, { mode: 0o600 });
    state.handled[job.id] = { updatedAt: job.updatedAt, at: new Date().toISOString(), exitCode: 0, report: reportFile, source };
  };
  const act = async (job, verdict, source, prompt, output) => {
    let action = 'none';
    if (verdict.class === 'TRANSIENT') {
      const used = Number(state.autoRetries[job.id]) || 0;
      if (used >= maxAutoRetries) {
        action = `not retried: already retried ${used} time(s) by the watcher`;
        verdict = { ...verdict, owner: verdict.owner && verdict.owner !== 'nothing' ? verdict.owner : 'It failed the same way after an automatic retry. Open the step, check the screenshot, then retry or cancel.' };
      } else if (dryRun) {
        action = 'would retry';
      } else {
        const result = await retryJob(baseUrl, token, job);
        if (result.ok) state.autoRetries[job.id] = used + 1;
        action = result.message;
      }
    }
    if (dryRun) { log(`Job ${job.id}: ${verdict.class} (${source}) → ${action}`); return; }
    record(job, verdict, action, source, prompt, output);
    log(`Job ${job.id}: ${verdict.class} via ${source}; ${action}`);
  };

  // Usage spent: local rules and remembered verdicts still run; Hermes waits.
  const agentPaused = state.pausedUntil && new Date(state.pausedUntil) > now;
  let handledCount = 0;
  const forAgent = new Map();
  for (const job of failures) {
    const rule = localRule(job);
    const signature = failureSignature(job);
    const known = state.verdicts[signature];
    const fresh = known && (now - new Date(known.at)) < verdictTtlMs;
    // A rule or verdict says TRANSIENT, but this job already used its watcher
    // retry: it is not transient after all, so Hermes takes a look.
    const exhausted = (Number(state.autoRetries[job.id]) || 0) >= maxAutoRetries;
    if (rule && !exhausted) {
      await act(job, { class: 'TRANSIENT', cause: rule.cause, owner: 'nothing' }, `rule ${rule.id} (no agent call)`);
      state.calls.saved += 1;
      handledCount += 1;
    } else if (fresh && !(known.class === 'TRANSIENT' && exhausted)) {
      await act(job, known, `remembered verdict from ${known.at.slice(0, 10)} (no agent call)`);
      state.calls.saved += 1;
      handledCount += 1;
    } else {
      if (!forAgent.has(signature)) forAgent.set(signature, []);
      forAgent.get(signature).push(job);
    }
  }
  if (!dryRun) writeState(stateFile, state);

  if (forAgent.size && agentPaused) {
    log(`Agent out of usage; ${forAgent.size} failure type(s) wait until ${state.pausedUntil} (${state.pauseReason}).`);
    return { waited: true, handled: handledCount, state };
  }

  let calls = 0;
  for (const [signature, jobs] of forAgent) {
    if (calls >= perTick) break;
    const job = jobs[0];
    const logTail = await readLogTail(baseUrl, token, job.id);
    const prompt = buildPrompt(job, baseUrl, { jobs, logTail, autoRetries: Number(state.autoRetries[job.id]) || 0 });
    if (dryRun) { log(`--- would send ${jobs.length} job(s) [${jobs.map((item) => item.id).join(', ')}] in one call ---\n${prompt}`); calls += 1; continue; }
    log(`Asking the agent once about ${jobs.length} job(s) failing as: ${signature}`);
    const result = await runAgent(command, prompt, timeoutMs);
    calls += 1;
    state.calls.agent += 1;
    const verdict = parseVerdict(result.output);
    const limit = parseUsageLimit(result.output, new Date());
    // A finished answer always has a CLASS line; usage-limit wording without one
    // means the agent never got to work, whatever its exit code.
    if (limit && !verdict) {
      const backoffMs = limit.resetAt ? 0 : fallbackBackoff(state.backoffMs);
      const resetAt = limit.resetAt || new Date(Date.now() + backoffMs);
      // Leave the jobs unhandled: they are picked up first once usage resets.
      Object.assign(state, { pausedUntil: resetAt.toISOString(), pauseReason: `usage limit while handling job ${job.id}`, backoffMs });
      writeState(stateFile, state);
      log(`Agent is out of usage. Job ${job.id} waits until ${state.pausedUntil}.`);
      return { paused: true, handled: handledCount, state };
    }
    Object.assign(state, { pausedUntil: '', pauseReason: '', backoffMs: 0 });
    if (!verdict) {
      // No usable answer: report it once, and do not remember anything.
      for (const item of jobs) {
        record(item, { class: 'UNKNOWN', cause: `The agent exited ${result.code} without a verdict`, owner: 'Open the job and check the step log and screenshot.' }, 'none', 'agent (no verdict)', prompt, result.output);
        handledCount += 1;
      }
      writeState(stateFile, state);
      continue;
    }
    state.verdicts[signature] = { ...verdict, at: new Date().toISOString(), jobId: job.id };
    if (verdict.rule && !dryRun) {
      saveStudioRule(verdict.rule, env);
      log(`Saved screen rule "${verdict.rule.id}" (${verdict.rule.fix}) for the Studio uploader.`);
    }
    for (const item of jobs) {
      await act(item, verdict, jobs.length > 1 ? `agent (1 call for ${jobs.length} jobs)` : 'agent', item === job ? prompt : '', item === job ? result.output : '');
      handledCount += 1;
    }
    state.calls.saved += jobs.length - 1;
    writeState(stateFile, state);
  }
  log(`Agent calls this tick: ${calls}. Total: ${state.calls.agent} made, ${state.calls.saved} avoided.`);
  return { handled: handledCount, calls, state };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const args = new Set(process.argv.slice(2));
  if (args.has('--forget-verdicts')) {
    const file = path.join(path.resolve(process.env.VIDEO_WATCH_STATE_DIR || 'video-work/agent-watch'), 'state.json');
    const state = readState(file);
    const count = Object.keys(state.verdicts || {}).length;
    writeState(file, { ...state, verdicts: {} });
    console.log(`Forgot ${count} remembered verdict(s).`);
  } else if (args.has('--status')) {
    const file = path.join(path.resolve(process.env.VIDEO_WATCH_STATE_DIR || 'video-work/agent-watch'), 'state.json');
    console.log(JSON.stringify(readState(file), null, 2));
  } else {
    tick({ dryRun: args.has('--dry-run'), markSeen: args.has('--mark-seen') }).catch((error) => { console.error(`watch_failed_jobs: ${error.message}`); process.exitCode = 1; });
  }
}
