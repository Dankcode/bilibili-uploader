import assert from 'node:assert/strict';
import test from 'node:test';
import db from '../src/lib/db/sqlite.js';
import { classifyFailure, getAttention } from '../src/lib/operations/attention.js';
import { channelForJob } from '../src/lib/operations/channels.js';

const stamp = () => new Date().toISOString();
function failedJob(error, { uploadMethod = 'api', authorizationId = '' } = {}) {
  const now = stamp();
  const jobId = Number(db.prepare(`INSERT INTO video_jobs (source_id, source_input, uploader_id, options_json, status, current_step, error, max_attempts, created_at, updated_at)
    VALUES ('bilibili', 'x', 'youtube', ?, 'failed', 'processor:videoEditor', ?, 3, ?, ?)`).run(JSON.stringify({ youtube: { uploadMethod } }), error, now, now).lastInsertRowid);
  db.prepare("INSERT INTO video_job_steps (job_id, step, attempt, status) VALUES (?, 'processor:videoEditor', 1, 'failed')").run(jobId);
  if (authorizationId) db.prepare('INSERT INTO youtube_upload_bindings (job_id, authorization_id, created_at, updated_at) VALUES (?, ?, ?, ?)').run(jobId, authorizationId, now, now);
  return db.prepare('SELECT * FROM video_jobs WHERE id = ?').get(jobId);
}

test('transient failures go to Hermes; sign-in and credential failures come to the owner', () => {
  assert.equal(classifyFailure(failedJob('Video editor job job_1 timed out; retry resumes the saved job.')).owner, 'hermes');
  assert.equal(classifyFailure(failedJob('YouTube Studio (verify_channel): The browser is not signed into the calibrated channel')).owner, 'you');
  assert.equal(classifyFailure(failedJob("google.auth.exceptions.RefreshError: ('invalid_grant: Bad Request')")).owner, 'you');
});

test('a job shows the channel it uploads to', () => {
  const now = stamp();
  db.prepare("INSERT INTO youtube_authorizations (id, email_address, channel_id, channel_title, credential_ref, scopes_json, created_at, updated_at) VALUES ('auth-att', 'a@x.com', 'UCatt', 'Attention Channel', 'cred-att', '[]', ?, ?)").run(now, now);
  const bound = failedJob('timeout', { authorizationId: 'auth-att' });
  assert.equal(channelForJob(bound).title, 'Attention Channel');
  assert.equal(channelForJob(failedJob('timeout', { uploadMethod: 'studio' })).kind, 'studio');
});

test('the dashboard card splits failures between Hermes and the owner', () => {
  const attention = getAttention();
  assert.ok(attention.items.some((item) => item.owner === 'hermes' && /timed out/.test(item.headline)));
  assert.ok(attention.items.some((item) => item.owner === 'you' && /Reconnect/.test(item.action)));
  assert.equal(attention.you + attention.hermes, attention.items.length);
});
