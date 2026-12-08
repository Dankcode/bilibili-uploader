import assert from 'node:assert/strict';
import test from 'node:test';
import db from '../src/lib/db/sqlite.js';
import { retryJob, retryBlocker } from '../src/lib/pipeline/pipeline.js';
import { executeOperation } from '../src/lib/agent/service.js';
import { POST as legacyPOST } from '../src/app/api/pipeline/jobs/route.js';

process.env.VIDEO_AGENT_TOKEN = 'test-agent-token-never-operator';
process.env.VIDEO_OPERATOR_TOKEN = 'test-operator-token-never-agent';
const stamp = () => new Date().toISOString();
let receiptSeq = 0;

/** A failed YouTube job whose upload step has used `attempt` attempts. */
function failedUploadJob({ attempt = 1, maxAttempts = 3, uploadMethod = 'studio' } = {}) {
  const now = stamp();
  const { lastInsertRowid: jobId } = db.prepare(`
    INSERT INTO video_jobs (source_id, source_input, processor_ids_json, uploader_id, options_json, status, current_step, error, max_attempts, created_at, updated_at)
    VALUES ('bilibili', 'https://www.bilibili.com/video/BV0000000001', '["metadata"]', 'youtube', ?, 'failed', 'uploader:youtube', 'boom', ?, ?, ?)
  `).run(JSON.stringify({ youtube: { uploadMethod } }), maxAttempts, now, now);
  db.prepare("INSERT INTO video_job_steps (job_id, step, attempt, status) VALUES (?, 'source:bilibili', 1, 'ok')").run(jobId);
  db.prepare("INSERT INTO video_job_steps (job_id, step, attempt, status) VALUES (?, 'processor:metadata', 1, 'ok')").run(jobId);
  const { lastInsertRowid: stepId } = db.prepare("INSERT INTO video_job_steps (job_id, step, attempt, status) VALUES (?, 'uploader:youtube', ?, 'failed')").run(jobId, attempt);
  return { jobId: Number(jobId), stepId: Number(stepId) };
}

function sentReceipt(jobId, stepId) {
  const now = stamp();
  receiptSeq += 1;
  return Number(db.prepare(`
    INSERT INTO upload_receipts (idempotency_key, job_id, step_id, attempt, destination_id, title, state, created_at, sent_at, updated_at)
    VALUES (?, ?, ?, 1, 'youtube', 'Fixture title', 'sent', ?, ?, ?)
  `).run(`retry-test-${receiptSeq}-${jobId}`, jobId, stepId, now, now, now).lastInsertRowid);
}

const jobStatus = (jobId) => db.prepare('SELECT status, max_attempts FROM video_jobs WHERE id = ?').get(jobId);
const post = (body) => legacyPOST(new Request('http://127.0.0.1:4455/api/pipeline/jobs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));

test('a plain retry under the cap queues the job', () => {
  const { jobId } = failedUploadJob({ attempt: 1 });
  assert.equal(retryBlocker(jobId), null);
  assert.equal(retryJob(jobId).status, 'queued');
});

test('at the cap, retry is refused with RETRY_LIMIT and does not change the job', () => {
  const { jobId } = failedUploadJob({ attempt: 3 });
  assert.equal(retryBlocker(jobId).code, 'RETRY_LIMIT');
  assert.throws(() => retryJob(jobId), (error) => error.code === 'RETRY_LIMIT' && error.status === 409);
  assert.equal(jobStatus(jobId).status, 'failed');
});

test('operator override allows exactly one attempt past the cap', () => {
  const { jobId, stepId } = failedUploadJob({ attempt: 3 });
  assert.equal(retryJob(jobId, { overrideLimit: true }).status, 'queued');
  assert.equal(jobStatus(jobId).max_attempts, 4);
  assert.equal(db.prepare('SELECT attempt, status FROM video_job_steps WHERE id = ?').get(stepId).attempt, 4);
  // That attempt fails too: the raised cap is spent, so a plain retry is refused again.
  db.prepare("UPDATE video_jobs SET status = 'failed' WHERE id = ?").run(jobId);
  db.prepare("UPDATE video_job_steps SET status = 'failed' WHERE id = ?").run(stepId);
  assert.equal(retryBlocker(jobId).code, 'RETRY_LIMIT');
});

test('an unsettled Studio receipt blocks retry before an attempt is spent', () => {
  const { jobId, stepId } = failedUploadJob({ attempt: 1 });
  const receiptId = sentReceipt(jobId, stepId);
  const blocker = retryBlocker(jobId);
  assert.equal(blocker.code, 'RECEIPT_UNSETTLED');
  assert.equal(blocker.receipt.id, receiptId);
  assert.throws(() => retryJob(jobId), (error) => error.code === 'RECEIPT_UNSETTLED' && error.receipt.id === receiptId);
  assert.equal(db.prepare('SELECT attempt FROM video_job_steps WHERE id = ?').get(stepId).attempt, 1);
});

test('an API-method receipt does not block: the worker reconciles it itself', () => {
  const { jobId, stepId } = failedUploadJob({ attempt: 1, uploadMethod: 'api' });
  sentReceipt(jobId, stepId);
  assert.equal(retryBlocker(jobId), null);
});

test('settling as never-arrived and retrying happen in one call, even at the cap', () => {
  const { jobId, stepId } = failedUploadJob({ attempt: 3 });
  const receiptId = sentReceipt(jobId, stepId);
  assert.equal(retryJob(jobId, { settleReceipt: { id: receiptId, resolution: 'abandon' }, overrideLimit: true }).status, 'queued');
  assert.equal(db.prepare('SELECT state, resolved_by FROM upload_receipts WHERE id = ?').get(receiptId).state, 'abandoned');
});

test('settling as arrived needs a real YouTube URL', () => {
  const { jobId, stepId } = failedUploadJob({ attempt: 1 });
  const receiptId = sentReceipt(jobId, stepId);
  assert.throws(() => retryJob(jobId, { settleReceipt: { id: receiptId, resolution: 'confirm', url: 'not a url' } }), /YouTube (watch URL|video ID or URL)/);
  retryJob(jobId, { settleReceipt: { id: receiptId, resolution: 'confirm', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' } });
  assert.equal(db.prepare('SELECT state FROM upload_receipts WHERE id = ?').get(receiptId).state, 'confirmed');
});

test('the console route returns the blocker code, and passes the override through', async () => {
  const { jobId } = failedUploadJob({ attempt: 3 });
  const refused = await post({ action: 'retry', jobId });
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).code, 'RETRY_LIMIT');
  const allowed = await post({ action: 'retry', jobId, overrideLimit: true });
  assert.equal(allowed.status, 200);
  assert.equal((await allowed.json()).job.status, 'queued');
});

test('an agent cannot settle receipts or pass the cap', async () => {
  const capped = failedUploadJob({ attempt: 3 });
  const ifMatch = db.prepare('SELECT updated_at FROM video_jobs WHERE id = ?').get(capped.jobId).updated_at;
  await assert.rejects(executeOperation('retry_job', { jobId: capped.jobId, ifMatch, idempotencyKey: `cap-${capped.jobId}` }, 'agent:test'), (error) => error.code === 'PRECONDITION_FAILED' && /owner/.test(error.message));
  assert.equal(jobStatus(capped.jobId).status, 'failed');
  const pending = failedUploadJob({ attempt: 1 });
  sentReceipt(pending.jobId, pending.stepId);
  const ifMatch2 = db.prepare('SELECT updated_at FROM video_jobs WHERE id = ?').get(pending.jobId).updated_at;
  await assert.rejects(executeOperation('retry_job', { jobId: pending.jobId, ifMatch: ifMatch2, idempotencyKey: `rcpt-${pending.jobId}` }, 'agent:test'), (error) => error.code === 'PRECONDITION_FAILED');
});

test('the process view tells the console why Retry would fail', async () => {
  const { jobId, stepId } = failedUploadJob({ attempt: 1 });
  const videoId = `retry-fixture-${jobId}`;
  const now = stamp();
  db.prepare("INSERT INTO video_records (id, title, created_at, updated_at) VALUES (?, 'Retry fixture', ?, ?)").run(videoId, now, now);
  db.prepare('UPDATE video_jobs SET video_record_id = ? WHERE id = ?').run(videoId, jobId);
  sentReceipt(jobId, stepId);
  const { getVideoProcessGraph } = await import('../src/lib/operations/store.js');
  const view = getVideoProcessGraph(videoId);
  assert.equal(view.capabilities.canRetry, true);
  assert.equal(view.capabilities.retryBlocker.code, 'RECEIPT_UNSETTLED');
});

test('run again from a middle step resets it and every later step, and sets aside their old outputs', async () => {
  const { rerunFromStep } = await import('../src/lib/pipeline/pipeline.js');
  const now = Date.now();
  const at = (minutes) => new Date(now + minutes * 60_000).toISOString();
  const { lastInsertRowid: jobId } = db.prepare(`
    INSERT INTO video_jobs (source_id, source_input, processor_ids_json, uploader_id, options_json, status, current_step, error, max_attempts, created_at, updated_at)
    VALUES ('bilibili', 'x', '["videoEditor","metadata"]', '', '{}', 'done', '', '', 3, ?, ?)`).run(at(0), at(0));
  const step = (name, start) => Number(db.prepare("INSERT INTO video_job_steps (job_id, step, attempt, status, started_at, finished_at) VALUES (?, ?, 1, 'ok', ?, ?)").run(jobId, name, at(start), at(start + 1)).lastInsertRowid);
  step('source:bilibili', 1);
  const editor = step('processor:videoEditor', 2);
  const metadata = step('processor:metadata', 3);
  const asset = (kind, minute) => Number(db.prepare("INSERT INTO video_assets (job_id, kind, file_path, meta_json, created_at) VALUES (?, ?, ?, '{}', ?)").run(jobId, kind, `/tmp/${kind}`, at(minute)).lastInsertRowid);
  const original = asset('original', 1.5);
  const edited = asset('videoEditor', 2.5);
  const meta = asset('metadata', 3.5);
  const result = rerunFromStep(Number(jobId), editor);
  assert.equal(result.status, 'queued');
  const steps = db.prepare('SELECT id, status, attempt FROM video_job_steps WHERE job_id = ? ORDER BY id').all(jobId);
  assert.deepEqual(steps.map((row) => row.status), ['ok', 'pending', 'pending']);
  assert.equal(steps.find((row) => row.id === editor).attempt, 2);
  const superseded = (id) => db.prepare('SELECT superseded_at FROM video_assets WHERE id = ?').get(id).superseded_at;
  assert.equal(superseded(original), '');
  assert.ok(superseded(edited));
  assert.ok(superseded(meta));
  assert.ok(metadata);
});

test('run again is refused while a job is running, and while an upload is unconfirmed', async () => {
  const { rerunFromStep } = await import('../src/lib/pipeline/pipeline.js');
  const { jobId, stepId } = failedUploadJob({ attempt: 1 });
  db.prepare("UPDATE video_jobs SET status = 'running' WHERE id = ?").run(jobId);
  assert.throws(() => rerunFromStep(jobId, stepId), (error) => error.code === 'NOT_RETRYABLE');
  db.prepare("UPDATE video_jobs SET status = 'failed' WHERE id = ?").run(jobId);
  const receiptId = sentReceipt(jobId, stepId);
  assert.throws(() => rerunFromStep(jobId, stepId), (error) => error.code === 'RECEIPT_UNSETTLED' && error.receipt.id === receiptId);
  assert.equal(rerunFromStep(jobId, stepId, { settleReceipt: { id: receiptId, resolution: 'abandon' } }).status, 'queued');
});

test('the console route accepts rerunFrom', async () => {
  const { jobId, stepId } = failedUploadJob({ attempt: 3 });
  const response = await post({ action: 'rerunFrom', jobId, stepId });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).job.fromStep, 'uploader:youtube');
});
