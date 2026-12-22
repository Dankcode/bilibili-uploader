/**
 * Edits to videos already on YouTube, made through the YouTube Studio page.
 *
 * Split between two processes on the server (the old laptop):
 *   - the web app only QUEUES: a request (one video or many) becomes a batch of
 *     rows in studio_edits and the call returns at once;
 *   - the worker (scripts/server_worker.mjs) RUNS them, oldest first, through
 *     scripts/python/studio_edit.py → scripts/studio_edit_dom.mjs. Consecutive
 *     rows for the same Studio account share one browser session.
 * When every row of a batch has finished, the worker writes the batch's
 * summary: the console shows it as a notice and Hermes is told (notifyAgent).
 *
 * Every edit is checked before anything is typed: the app's record of the
 * channel, the YouTube API when that channel is connected (read-only), and the
 * Studio page itself (channel, video, title). After saving, Studio is reloaded
 * and read again.
 */
import { spawn } from 'child_process';
import { randomUUID } from 'crypto';
import path from 'path';
import db from '../db/sqlite.js';
import { listStudioAccounts } from './accounts.js';
import { youtubeApiForAuthorization } from '../youtube/oauth.js';
import { notifyAgent } from '../pipeline/agentInput.js';
import { descriptionProblem, normalizeText } from './editText.js';

const REMOTE_ID = /^[A-Za-z0-9_-]{11}$/;
const ACCOUNT_ID = /^[a-z0-9][a-z0-9-]{1,40}$/;
const SCRIPT = () => path.join(process.cwd(), 'scripts', 'python', 'studio_edit.py');
const python = () => process.env.PYTHON_BIN || 'python3';
const BUSY_RETRY_MS = () => Number(process.env.STUDIO_EDIT_BUSY_RETRY_MS || 60_000);
const SESSION_LIMIT = 10;
const HEARTBEAT_MS = 20_000;
const STALE_MS = 3 * 60_000;
export const MAX_BATCH = 50;
// Failures the owner has to look at; the rest an agent may simply send again.
const OWNER_CODES = new Set(['NOT_SIGNED_IN', 'CHANNEL_MISMATCH', 'CHANNEL_AMBIGUOUS', 'TITLE_MISMATCH', 'VIDEO_NOT_FOUND', 'VIDEO_MISMATCH', 'INTERRUPTED', 'VERIFY_FAILED', 'NO_ACCOUNT', 'NO_CHANNEL']);
const FINISHED = ['done', 'checked', 'noop', 'failed', 'canceled'];

const fail = (message, status = 400, code = 'INVALID_INPUT') => Object.assign(new Error(message), { status, code });
const now = () => new Date().toISOString();
const parse = (value, fallback) => { try { return JSON.parse(value || ''); } catch { return fallback; } };

export function publicEdit(row) {
  if (!row) return null;
  return {
    id: row.id, batchId: row.batch_id, remoteId: row.remote_id, channelId: row.channel_id, accountId: row.account_id, field: row.field,
    description: row.new_text, before: row.before_text, after: row.after_text, expectedTitle: row.expected_title,
    checkOnly: Boolean(row.check_only), acceptTitle: Boolean(row.accept_title), status: row.status, note: row.note, code: row.code, error: row.error,
    checks: parse(row.checks_json, []), screenshot: row.shot, requestedBy: row.requested_by,
    createdAt: row.created_at, startedAt: row.started_at, finishedAt: row.finished_at, updatedAt: row.updated_at,
    ...(row.status === 'queued' ? { queuePosition: queuePosition(row.id) } : {}),
    ...(row.status === 'failed' ? { fixableBy: OWNER_CODES.has(row.code) ? 'owner' : 'agent' } : {}),
  };
}

function queuePosition(id) {
  return db.prepare("SELECT COUNT(*) AS count FROM studio_edits WHERE status IN ('queued', 'running') AND id <= ?").get(id).count;
}

function authorizationFor(channelId) {
  return db.prepare("SELECT * FROM youtube_authorizations WHERE channel_id = ? AND enabled = 1 AND status IN ('configured','active') ORDER BY updated_at DESC LIMIT 1").get(channelId);
}

function channelTitle(channelId) {
  return db.prepare('SELECT channel_title FROM youtube_authorizations WHERE channel_id = ? ORDER BY updated_at DESC LIMIT 1').get(channelId)?.channel_title || '';
}

/** What the app itself knows the video is called and says: the publication, then the job's metadata. */
function appKnowledge(publication) {
  const meta = parse(publication.metadata_json, {});
  const asset = publication.job_id
    ? parse(db.prepare("SELECT meta_json FROM video_assets WHERE job_id = ? AND kind = 'metadata' ORDER BY id DESC LIMIT 1").get(publication.job_id)?.meta_json, {})
    : {};
  const lastEdit = db.prepare("SELECT after_text FROM studio_edits WHERE remote_id = ? AND field = 'description' AND status = 'done' ORDER BY id DESC LIMIT 1").get(publication.remote_id);
  return {
    title: meta.title || meta.titleEn || asset.titleEn || '',
    description: lastEdit?.after_text ?? meta.description ?? asset.descriptionEn ?? '',
  };
}

function publicationFor(remoteId) {
  return db.prepare(`SELECT * FROM video_publications WHERE platform_id = 'youtube' AND remote_id = ? AND status != 'replaced'
    ORDER BY id DESC LIMIT 1`).get(remoteId);
}

/** Videos on YouTube the app uploaded, newest first, with the last edit of each. */
export function listPublishedVideos({ channelId = '', limit = 50 } = {}) {
  const rows = db.prepare(`
    SELECT p.*, vr.title AS record_title FROM video_publications p LEFT JOIN video_records vr ON vr.id = p.video_id
    WHERE p.platform_id = 'youtube' AND p.remote_id != '' AND p.status != 'replaced' AND (@channelId = '' OR p.channel_id = @channelId)
    ORDER BY COALESCE(NULLIF(p.published_at, ''), p.created_at) DESC LIMIT @limit
  `).all({ channelId, limit: Math.max(1, Math.min(200, Number(limit) || 50)) });
  const seen = new Set();
  return rows.filter((row) => !seen.has(row.remote_id) && seen.add(row.remote_id)).map((row) => {
    const known = appKnowledge(row);
    const last = db.prepare("SELECT * FROM studio_edits WHERE remote_id = ? AND field = 'description' ORDER BY id DESC LIMIT 1").get(row.remote_id);
    return {
      remoteId: row.remote_id, url: row.url || `https://www.youtube.com/watch?v=${row.remote_id}`, channelId: row.channel_id,
      channelTitle: channelTitle(row.channel_id), status: row.status, publishedAt: row.published_at || row.created_at,
      title: known.title || row.record_title || row.remote_id, expectedTitle: known.title, description: known.description,
      lastEdit: publicEdit(last),
    };
  });
}

export function listEdits({ remoteId = '', batchId = '', limit = 25 } = {}) {
  return db.prepare(`SELECT * FROM studio_edits WHERE field = 'description' AND (@remoteId = '' OR remote_id = @remoteId)
    AND (@batchId = '' OR batch_id = @batchId) ORDER BY id DESC LIMIT @limit`)
    .all({ remoteId, batchId, limit: Math.max(1, Math.min(100, Number(limit) || 25)) }).map(publicEdit);
}

/** Which Studio account holds a channel: by the channel ID Studio showed it, then by channel name. */
export function resolveAccount(channelId, accountId = '') {
  const { accounts } = listStudioAccounts();
  if (accountId) {
    const chosen = accounts.find((account) => account.id === accountId);
    if (!chosen) throw fail(`No Studio account ${accountId}`, 404, 'NO_ACCOUNT');
    if (chosen.channelId && chosen.channelId !== channelId) {
      throw fail(`${chosen.label} is signed in to ${chosen.channelName || chosen.channelId}, not the channel this video is on (${channelId})`, 409, 'CHANNEL_MISMATCH');
    }
    return chosen;
  }
  const byId = accounts.filter((account) => account.channelId === channelId);
  if (byId.length) return byId.find((account) => account.status === 'ready') || byId[0];
  const title = channelTitle(channelId).trim().toLowerCase();
  const byName = title ? accounts.filter((account) => !account.channelId && account.channelName.trim().toLowerCase() === title) : [];
  if (byName.length === 1) return byName[0];
  throw fail(`No Studio account is known to hold channel ${channelTitle(channelId) || channelId}. Use “Check channel” on the account that does (Channel wall or check_studio_channel), or pass accountId.`, 409, 'NO_ACCOUNT');
}

/** Everything that can be known about one item without opening Studio. Throws when it cannot be queued. */
function prepare(item) {
  const remoteId = String(item?.remoteId || '').trim();
  if (!REMOTE_ID.test(remoteId)) throw fail('Give the YouTube video ID (11 characters)');
  const accountId = String(item.accountId || '');
  if (accountId && !ACCOUNT_ID.test(accountId)) throw fail('Unknown Studio account ID');
  const text = String(item.description ?? '');
  const problem = descriptionProblem(text);
  if (problem) throw fail(problem);
  const publication = publicationFor(remoteId);
  if (!publication) throw fail(`The app has no upload ${remoteId}; only videos it uploaded can be edited here`, 404, 'NOT_FOUND');
  if (!/^UC[\w-]{22}$/.test(publication.channel_id || '')) throw fail(`The app did not record which channel ${remoteId} went to, so it cannot check the channel; nothing was queued`, 409, 'NO_CHANNEL');
  const account = resolveAccount(publication.channel_id, accountId);
  if (account.status !== 'ready') throw fail(`${account.label} is not signed in; sign it in from Studio accounts first`, 409, 'NOT_SIGNED_IN');
  if (db.prepare("SELECT 1 FROM studio_edits WHERE remote_id = ? AND field = 'description' AND status = 'running'").get(remoteId)) {
    throw fail(`${remoteId} is being edited right now; send this change again when that edit has finished`, 409, 'BUSY');
  }
  return {
    publication_id: publication.id, remote_id: remoteId, channel_id: publication.channel_id, account_id: account.id, new_text: text,
    expected_title: appKnowledge(publication).title, check_only: item.checkOnly ? 1 : 0, accept_title: item.acceptTitle ? 1 : 0,
  };
}

/**
 * Queue changes to several videos as one batch for the server to work
 * through. Every item is checked first: if any cannot be queued, nothing is,
 * and each problem is listed by video. A video already waiting is updated to
 * the newest text and moves into this batch.
 */
export function queueDescriptionEdits(items = [], principal = 'operator') {
  if (!Array.isArray(items) || !items.length) throw fail('Send at least one change');
  if (items.length > MAX_BATCH) throw fail(`Send at most ${MAX_BATCH} changes at a time`);
  const ids = items.map((item) => String(item?.remoteId || ''));
  if (new Set(ids).size !== ids.length) throw fail('Each video can appear only once in a batch');
  const prepared = []; const problems = [];
  for (const item of items) {
    try { prepared.push(prepare(item)); } catch (error) { problems.push({ remoteId: String(item?.remoteId || ''), code: error.code, status: error.status, message: error.message }); }
  }
  if (problems.length) {
    const single = items.length === 1;
    throw Object.assign(fail(single ? problems[0].message : `${problems.length} of ${items.length} changes cannot be queued; nothing was sent`,
      single ? problems[0].status || 400 : 400, single ? problems[0].code || 'INVALID_INPUT' : 'INVALID_INPUT'), { problems: problems.map(({ status: _status, ...item }) => item) });
  }
  const batchId = `edits-${randomUUID().slice(0, 12)}`;
  const at = now();
  const requestedBy = String(principal || 'operator').slice(0, 80);
  db.transaction(() => {
    db.prepare('INSERT INTO studio_edit_batches (id, requested_by, total, created_at) VALUES (?, ?, ?, ?)').run(batchId, requestedBy, prepared.length, at);
    for (const values of prepared) {
      const queued = db.prepare("SELECT id, batch_id FROM studio_edits WHERE remote_id = ? AND field = 'description' AND status = 'queued'").get(values.remote_id);
      if (queued) {
        // Only the newest text matters; it keeps its place in the queue.
        db.prepare(`UPDATE studio_edits SET batch_id = @batch, account_id = @account_id, new_text = @new_text, expected_title = @expected_title,
          check_only = @check_only, accept_title = @accept_title, requested_by = @by, checks_json = '[]', note = '', updated_at = @at WHERE id = @id`)
          .run({ ...values, id: queued.id, batch: batchId, by: requestedBy, at });
        if (queued.batch_id) shrinkBatch(queued.batch_id);
      } else {
        db.prepare(`INSERT INTO studio_edits (batch_id, publication_id, remote_id, channel_id, account_id, new_text, expected_title, check_only, accept_title, requested_by, created_at, updated_at)
          VALUES (@batch, @publication_id, @remote_id, @channel_id, @account_id, @new_text, @expected_title, @check_only, @accept_title, @by, @at, @at)`)
          .run({ ...values, batch: batchId, by: requestedBy, at });
      }
    }
  })();
  return { batch: getBatch(batchId), edits: listEdits({ batchId, limit: MAX_BATCH }) };
}

/** One video: a batch of one. */
export function queueDescriptionEdit(item = {}, principal = 'operator') {
  const { batch, edits } = queueDescriptionEdits([item], principal);
  return { ...edits[0], batch };
}

/** A batch lost a row to a newer one: it is smaller, and may already be complete. */
function shrinkBatch(batchId) {
  db.prepare('UPDATE studio_edit_batches SET total = MAX(0, total - 1) WHERE id = ?').run(batchId);
  finalizeBatch(batchId);
}

export function cancelEdit(id) {
  const row = db.prepare('SELECT * FROM studio_edits WHERE id = ?').get(Number(id));
  const changed = db.prepare("UPDATE studio_edits SET status = 'canceled', finished_at = ?, updated_at = ? WHERE id = ? AND status = 'queued'").run(now(), now(), Number(id)).changes;
  if (!changed) throw fail('Only an edit the server has not started can be canceled', 409, 'PRECONDITION_FAILED');
  if (row?.batch_id) finalizeBatch(row.batch_id);
  return publicEdit(db.prepare('SELECT * FROM studio_edits WHERE id = ?').get(Number(id)));
}

/** Ask Studio which channel an account's profile is signed in to; the worker records it. */
export function checkStudioChannel(accountId) {
  if (!ACCOUNT_ID.test(String(accountId || ''))) throw fail('Pick a Studio account');
  const account = listStudioAccounts().accounts.find((item) => item.id === accountId);
  if (!account) throw fail(`No Studio account ${accountId}`, 404, 'NO_ACCOUNT');
  if (account.status !== 'ready') throw fail(`${account.label} is not signed in`, 409, 'NOT_SIGNED_IN');
  if (!db.prepare("SELECT 1 FROM studio_edits WHERE field = 'channel_check' AND account_id = ? AND status IN ('queued','running')").get(accountId)) {
    db.prepare(`INSERT INTO studio_edits (field, remote_id, channel_id, account_id, new_text, requested_by, created_at, updated_at)
      VALUES ('channel_check', '', '', ?, '', 'operator', ?, ?)`).run(accountId, now(), now());
  }
  return serverState();
}

// ----------------------------------------------------------------------- reports

export function getBatch(batchId) {
  const batch = db.prepare('SELECT * FROM studio_edit_batches WHERE id = ?').get(batchId);
  if (!batch) return null;
  const counts = Object.fromEntries(db.prepare("SELECT status, COUNT(*) AS count FROM studio_edits WHERE batch_id = ? GROUP BY status").all(batchId).map((row) => [row.status, row.count]));
  return { id: batch.id, requestedBy: batch.requested_by, total: batch.total, counts, createdAt: batch.created_at,
    finishedAt: batch.finished_at, summary: parse(batch.summary_json, {}), reportedToAgent: Boolean(batch.reported_at), seen: Boolean(batch.seen_at) };
}

/** Finished batches the console has not shown yet: the "report back". */
export function unseenReports() {
  return db.prepare("SELECT id FROM studio_edit_batches WHERE finished_at != '' AND seen_at = '' ORDER BY finished_at DESC LIMIT 10").all().map((row) => getBatch(row.id));
}

export function markReportSeen(batchId) {
  db.prepare("UPDATE studio_edit_batches SET seen_at = ? WHERE id = ? AND seen_at = ''").run(now(), String(batchId || ''));
  return getBatch(batchId);
}

/** When the last row of a batch finishes: write the summary once, and tell Hermes. */
function finalizeBatch(batchId) {
  const batch = db.prepare('SELECT * FROM studio_edit_batches WHERE id = ?').get(batchId);
  if (!batch || batch.finished_at) return null;
  const rows = db.prepare('SELECT * FROM studio_edits WHERE batch_id = ?').all(batchId);
  if (rows.some((row) => !FINISHED.includes(row.status))) return null;
  const count = (status) => rows.filter((row) => row.status === status).length;
  const failures = rows.filter((row) => row.status === 'failed').map(publicEdit)
    .map(({ id, remoteId, code, error, fixableBy }) => ({ id, remoteId, code, error, fixableBy }));
  const summary = { saved: count('done'), checked: count('checked'), unchanged: count('noop'), failed: failures.length, canceled: count('canceled'),
    needsYou: failures.filter((item) => item.fixableBy === 'owner').length, failures };
  const at = now();
  if (!db.prepare("UPDATE studio_edit_batches SET summary_json = ?, finished_at = ? WHERE id = ? AND finished_at = ''").run(JSON.stringify(summary), at, batchId).changes) return null;
  notifyAgent({ event: 'edit_batch_finished', batchId, requestedBy: batch.requested_by, summary, mcpTool: 'list_video_edits' })
    .then((result) => { if (result.delivered) db.prepare('UPDATE studio_edit_batches SET reported_at = ? WHERE id = ?').run(now(), batchId); })
    .catch(() => {});
  return summary;
}

/** What the server is doing, for the console's status line. */
export function serverState() {
  const running = db.prepare("SELECT * FROM studio_edits WHERE status = 'running' ORDER BY started_at, id LIMIT 1").get();
  const worker = db.prepare("SELECT host, heartbeat_at FROM runtime_workers WHERE role = 'pipeline' AND status IN ('online','paused') ORDER BY heartbeat_at DESC LIMIT 1").get();
  return {
    queued: db.prepare("SELECT COUNT(*) AS count FROM studio_edits WHERE status = 'queued'").get().count,
    running: db.prepare("SELECT COUNT(*) AS count FROM studio_edits WHERE status = 'running'").get().count,
    current: running ? { id: running.id, field: running.field, remoteId: running.remote_id, accountId: running.account_id, note: running.note, startedAt: running.started_at } : null,
    worker: worker ? { host: worker.host, online: Date.now() - Date.parse(worker.heartbeat_at) < 2 * 60_000, heartbeatAt: worker.heartbeat_at } : null,
    lastCheck: (() => {
      const row = db.prepare("SELECT * FROM studio_edits WHERE field = 'channel_check' AND status IN ('done','failed') ORDER BY id DESC LIMIT 1").get();
      return row ? { accountId: row.account_id, ok: row.status === 'done', channelId: row.channel_id, error: row.error, at: row.finished_at } : null;
    })(),
  };
}

// ----------------------------------------------------------------------- worker side

/** Worker startup and every cycle: rows whose worker stopped showing life cannot be trusted to have saved. */
export function recoverStaleEdits() {
  const cutoff = new Date(Date.now() - STALE_MS).toISOString();
  const stale = db.prepare("SELECT id, batch_id, field FROM studio_edits WHERE status = 'running' AND heartbeat_at < ?").all(cutoff);
  for (const row of stale) {
    db.prepare(`UPDATE studio_edits SET status = ?, code = 'INTERRUPTED', note = '', finished_at = ?, updated_at = ?,
      error = 'The server stopped during this edit. Open the video in Studio to see whether it saved, then send it again.' WHERE id = ?`)
      .run('failed', now(), now(), row.id);
    if (row.batch_id) finalizeBatch(row.batch_id);
  }
  return stale.length;
}

function addCheck(id, check) {
  const row = db.prepare('SELECT checks_json FROM studio_edits WHERE id = ?').get(id);
  db.prepare('UPDATE studio_edits SET checks_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify([...parse(row?.checks_json, []), check]), now(), id);
}

function finish(id, fields) {
  const row = db.prepare('SELECT checks_json FROM studio_edits WHERE id = ?').get(id);
  db.prepare(`UPDATE studio_edits SET status = @status, code = @code, error = @error, before_text = @before, after_text = @after,
    checks_json = @checks, shot = @shot, note = '', finished_at = @at, updated_at = @at WHERE id = @id`).run({
    id, status: fields.status, code: fields.code || '', error: fields.error || '', before: fields.before ?? '', after: fields.after ?? '',
    checks: JSON.stringify([...parse(row?.checks_json, []), ...(fields.checks || [])]), shot: fields.shot || '', at: now(),
  });
}

/** Why the API could not be asked, in words that name no file or secret. */
function apiProblem(error) {
  const message = String(error?.message || error);
  if (error?.code === 'ENOENT') return 'this channel\'s saved API credentials are missing; reconnect it in Connections';
  if (/invalid_grant|unauthorized|401/i.test(message)) return 'the channel\'s API connection has expired; reconnect it in Connections';
  if (/quota/i.test(message)) return 'today\'s API quota is used up';
  return 'the YouTube API did not answer';
}

async function apiVideo(channelId, remoteId) {
  const authorization = authorizationFor(channelId);
  if (!authorization) return null;
  const youtube = youtubeApiForAuthorization({ clientRef: authorization.client_ref || authorization.credential_ref, credentialRef: authorization.credential_ref });
  const response = await youtube.videos.list({ part: ['snippet'], id: [remoteId], maxResults: 1 });
  return { item: response.data.items?.[0] || null };
}

/** Before Studio: does the API (when connected) agree the video is on this channel? Returns false to stop the edit. */
async function precheck(row) {
  let found;
  try { found = await apiVideo(row.channel_id, row.remote_id); }
  catch (error) { addCheck(row.id, { name: 'api', ok: null, detail: `YouTube API check skipped: ${apiProblem(error)}` }); return true; }
  if (!found) { addCheck(row.id, { name: 'api', ok: null, detail: 'No API connection for this channel; Studio checks only' }); return true; }
  if (!found.item) { finish(row.id, { status: 'failed', code: 'VIDEO_NOT_FOUND', error: `The YouTube API cannot find ${row.remote_id} on this channel's connection; it may have been deleted` }); return false; }
  const { channelId, title } = found.item.snippet || {};
  if (channelId !== row.channel_id) {
    finish(row.id, { status: 'failed', code: 'CHANNEL_MISMATCH', error: `The YouTube API says ${row.remote_id} is on channel ${channelId}, but the app recorded ${row.channel_id}; nothing was changed` });
    return false;
  }
  // The API's title is what YouTube shows now: the Studio page must match it.
  db.prepare('UPDATE studio_edits SET expected_title = ? WHERE id = ?').run(title || row.expected_title, row.id);
  addCheck(row.id, { name: 'api', ok: true, detail: `YouTube API: on ${channelId}${row.expected_title && normalizeText(row.expected_title) !== normalizeText(title) ? `; title on YouTube is now “${title}” (the app had “${row.expected_title}”)` : ''}` });
  return true;
}

async function postcheck(row) {
  try {
    const found = await apiVideo(row.channel_id, row.remote_id);
    if (!found?.item) return;
    const same = normalizeText(found.item.snippet?.description) === normalizeText(row.new_text);
    addCheck(row.id, { name: 'api-after', ok: same, detail: same ? 'YouTube API shows the new description' : 'YouTube API still shows the old description; it can lag a few minutes' });
  } catch { /* the Studio reload already confirmed it */ }
}

function recordOnPublication(row) {
  const publication = db.prepare('SELECT id, metadata_json FROM video_publications WHERE id = ?').get(row.publication_id);
  if (!publication) return;
  const meta = { ...parse(publication.metadata_json, {}), description: row.new_text, descriptionUpdatedAt: now(), descriptionEditId: row.id };
  db.prepare('UPDATE video_publications SET metadata_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(meta), now(), publication.id);
}

function spawnRun(payload, onLine) {
  return new Promise((resolve) => {
    const child = spawn(python(), [SCRIPT(), 'run'], { stdio: ['pipe', 'pipe', 'pipe'], env: process.env });
    child.stdin.end(JSON.stringify(payload));
    let buffer = ''; let stderr = ''; let result = null;
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      const lines = buffer.split('\n'); buffer = lines.pop();
      for (const line of lines) {
        const match = line.match(/^(STUDIO_EVENT|STUDIO_RESULT|EDIT_RESULT) (.+)$/);
        if (!match) continue;
        try { const data = JSON.parse(match[2]); if (match[1] === 'STUDIO_RESULT') result = data; else onLine(match[1], data); } catch { /* not ours */ }
      }
    });
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000); });
    child.on('error', (error) => resolve({ ok: false, error: error.message }));
    child.on('close', (code) => resolve(result || { ok: false, error: `Stopped (exit ${code})${stderr ? `: ${stderr.trim().split('\n').pop()}` : ''}` }));
  });
}

/**
 * Claim the oldest waiting row, plus the rows right after it that use the same
 * Studio account (one browser session, order kept). Returns the claimed rows.
 */
function claim(workerId) {
  return db.transaction(() => {
    const eligible = db.prepare("SELECT * FROM studio_edits WHERE status = 'queued' AND retry_after <= ? ORDER BY id LIMIT ?").all(now(), SESSION_LIMIT * 4);
    if (!eligible.length) return [];
    const first = eligible[0];
    const run = [first];
    if (first.field === 'description') {
      for (const row of eligible.slice(1)) {
        if (row.account_id !== first.account_id || row.field !== 'description' || run.length >= SESSION_LIMIT) break;
        run.push(row);
      }
    }
    const at = now();
    for (const row of run) {
      db.prepare(`UPDATE studio_edits SET status = 'running', worker_id = ?, started_at = ?, heartbeat_at = ?, note = ?, updated_at = ? WHERE id = ? AND status = 'queued'`)
        .run(workerId, at, at, row === first ? 'Starting the Studio browser' : 'Next in this Studio session', at, row.id);
    }
    return run.map((row) => db.prepare('SELECT * FROM studio_edits WHERE id = ?').get(row.id));
  })();
}

function putBack(rows, note) {
  const retryAfter = new Date(Date.now() + BUSY_RETRY_MS()).toISOString();
  for (const row of rows) {
    db.prepare(`UPDATE studio_edits SET status = 'queued', worker_id = '', started_at = '', heartbeat_at = '', note = ?, retry_after = ?, updated_at = ?
      WHERE id = ? AND status = 'running'`).run(note, retryAfter, now(), row.id);
  }
}

/**
 * Worker: run the next session of edits (or one channel check). Returns true
 * when it did something, false when nothing was waiting.
 */
export async function runNextEditBatch(workerId = `worker-${process.pid}`) {
  recoverStaleEdits();
  const rows = claim(workerId);
  if (!rows.length) return false;
  const ids = rows.map((row) => row.id);
  const beat = setInterval(() => {
    db.prepare(`UPDATE studio_edits SET heartbeat_at = ? WHERE status = 'running' AND id IN (${ids.map(() => '?').join(',')})`).run(now(), ...ids);
  }, HEARTBEAT_MS);
  beat.unref?.();
  try {
    if (rows[0].field === 'channel_check') await runChannelCheck(rows[0]);
    else await runEditSession(rows);
  } finally {
    clearInterval(beat);
    for (const batchId of new Set(rows.map((row) => row.batch_id).filter(Boolean))) finalizeBatch(batchId);
  }
  return true;
}

async function runChannelCheck(row) {
  const result = await spawnRun({ accountId: row.account_id, mode: 'identify' }, () => {});
  if (result.code === 'BUSY') { putBack([row], 'Waiting for an upload to finish with the Studio browser'); return; }
  const identity = result.identity || {};
  if (identity.ok) {
    db.prepare("UPDATE studio_edits SET channel_id = ?, after_text = ? WHERE id = ?").run(identity.channelId || '', identity.channelName || '', row.id);
    finish(row.id, { status: 'done', after: identity.channelName || '' });
  } else {
    finish(row.id, { status: 'failed', code: identity.code || result.code || 'FAILED', error: identity.error || result.error || 'Studio did not show a channel' });
  }
}

async function runEditSession(rows) {
  const accountId = rows[0].account_id;
  const ready = [];
  for (const row of rows) if (await precheck(row)) ready.push(db.prepare('SELECT * FROM studio_edits WHERE id = ?').get(row.id));
  if (!ready.length) return;
  const byId = new Map(ready.map((row) => [row.id, row]));
  const result = await spawnRun({ accountId, mode: 'edit', edits: ready.map((row) => ({
    id: row.id, remoteId: row.remote_id, expectedChannelId: row.channel_id, expectedTitle: row.expected_title,
    description: row.new_text, checkOnly: Boolean(row.check_only), acceptTitle: Boolean(row.accept_title),
  })) }, (tag, data) => {
    if (tag === 'STUDIO_EVENT') {
      if (data.id && data.note) db.prepare("UPDATE studio_edits SET note = ?, updated_at = ? WHERE id = ? AND status = 'running'").run(String(data.note).slice(0, 200), now(), Number(data.id));
      return;
    }
    const row = byId.get(Number(data.id));
    if (!row) return;
    finish(row.id, data.ok
      ? { status: data.status, before: data.before, after: data.after ?? '', checks: data.checks, shot: data.shot }
      : { status: 'failed', code: data.code, error: data.error, before: data.before, checks: data.checks, shot: data.shot });
    if (data.ok && data.status === 'done') recordOnPublication(row);
  });
  const unfinished = ready.filter((row) => db.prepare('SELECT status FROM studio_edits WHERE id = ?').get(row.id).status === 'running');
  if (result.code === 'BUSY') { putBack(unfinished, 'Waiting for an upload to finish with the Studio browser'); return; }
  for (const row of unfinished) finish(row.id, { status: 'failed', code: result.code || 'FAILED', error: result.error || 'The Studio run ended before reaching this video' });
  for (const row of ready) {
    const after = db.prepare('SELECT * FROM studio_edits WHERE id = ?').get(row.id);
    if (after.status === 'done') await postcheck(after);
  }
}
