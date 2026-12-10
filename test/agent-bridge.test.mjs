import assert from 'node:assert/strict';
import test from 'node:test';
import db from '../src/lib/db/sqlite.js';
import { operations, openApiDocument } from '../src/lib/agent/contract.js';
import { executeOperation, readAgentResource, listAgentActions } from '../src/lib/agent/service.js';
import { operatorGuard, internalApiBase } from '../src/lib/agent/auth.js';
import { POST as sessionPOST } from '../src/app/api/auth/session/route.js';
import { saveScrapedBilibiliVideos, getSavedCreatorVideo } from '../src/lib/video/scrapedCatalog.js';
import { createJob, validateJobInput, approveMetadata, runNextQueuedJob, bulkJobAction } from '../src/lib/pipeline/pipeline.js';
import { GET as agentGET, POST as agentPOST } from '../src/app/api/agent/v1/[...path]/route.js';
import { POST as legacyPOST } from '../src/app/api/pipeline/jobs/route.js';
import { POST as runtimePOST } from '../src/app/api/runtime/settings/route.js';
import { registerYouTubeAuthorization } from '../src/lib/youtube/authorizations.js';

process.env.VIDEO_AGENT_TOKEN = 'test-agent-token-never-operator';
process.env.VIDEO_OPERATOR_TOKEN = 'test-operator-token-never-agent';
const principal = 'agent:test';
const call = (name, input) => executeOperation(name, input, principal);
const bv = (n) => `BV${String(n).padStart(10, '0')}`;
function seed(creator, n = 1) {
  saveScrapedBilibiliVideos(creator, Array.from({ length: n }, (_, index) => ({ bvid: bv(Number(creator) * 100 + index), name: `Title ${index}`, description: 'Description', durationSeconds: 40 })));
  return Array.from({ length: n }, (_, index) => getSavedCreatorVideo(creator, bv(Number(creator) * 100 + index)));
}
function fixtureJob(status = 'review', uploaderId = '') {
  const job = createJob({ sourceId: 'bilibili', sourceInput: `https://www.bilibili.com/video/${bv(999)}`, processorIds: ['metadata'], uploaderId: '' });
  db.prepare("UPDATE video_jobs SET status = ?, current_step = 'review:metadata', uploader_id = ?, agent_principal = ? WHERE id = ?").run(status, uploaderId, principal, job.id);
  db.prepare("INSERT INTO video_assets (job_id, kind, file_path, meta_json, created_at) VALUES (?, 'metadata', '', ?, ?)").run(job.id, JSON.stringify({ titleEn: 'Old', descriptionEn: 'Old description', tags: ['old'] }), new Date().toISOString());
  return job.id;
}

test('one shared contract has 35 tools, matching REST/OpenAPI, and exposes record deletion and the agent translation hold', () => {
  assert.equal(operations.length, 35);
  for (const name of ['list_agent_requests', 'get_agent_request', 'submit_translation', 'get_job_captions', 'list_studio_accounts', 'switch_studio_account', 'start_studio_signin']) assert.ok(operations.some((op) => op.name === name), name);
  assert.equal(readAgentResource('videops://manifest').humanApprovalRequired, false);
  const spec = openApiDocument();
  for (const op of operations) assert.equal(spec.paths[op.path][op.method.toLowerCase()].operationId, op.name);
  assert.ok(!operations.some((op) => /approve|sql|runtime/.test(op.name)));
});

test('MCP and app routes no longer require operator sign-in; internal proxy target stays local', async () => {
  const request = new Request('http://localhost:4455/api/pipeline/jobs', { method: 'POST', headers: { Authorization: `Bearer ${process.env.VIDEO_AGENT_TOKEN}`, Origin: 'http://localhost:4455', 'x-video-ops-local': '1' }, body: JSON.stringify({ action: 'approveMetadata', jobId: 1 }) });
  assert.equal(operatorGuard(request), null);
  assert.equal((await legacyPOST(request)).status, 400); // Missing job, not an auth rejection.
  assert.match(internalApiBase(), /^http:\/\/127\.0\.0\.1:\d+$/);
  const sessionResponse = await sessionPOST(new Request('http://localhost:4455/api/auth/session', { method: 'POST', headers: { Origin: 'http://localhost:4455' }, body: JSON.stringify({ token: process.env.VIDEO_OPERATOR_TOKEN }) }));
  assert.equal(sessionResponse.status, 200); assert.equal(sessionResponse.headers.get('set-cookie'), null);
  const missingOrigin = await runtimePOST(new Request('http://localhost:4455/api/runtime/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"action":"invalid"}' }));
  assert.equal(missingOrigin.status, 400);
  assert.match(JSON.stringify(await missingOrigin.json()), /Unknown action/);
});

test('MCP REST needs no bearer and retains typed arguments and known operation names', async () => {
  assert.equal((await agentGET(new Request('http://localhost:4455/api/agent/v1/work'), { params: { path: ['work'] } })).status, 200);
  const headers = { Authorization: `Bearer ${process.env.VIDEO_AGENT_TOKEN}` };
  const invalid = await agentGET(new Request('http://localhost:4455/api/agent/v1/work?limit=26', { headers }), { params: { path: ['work'] } });
  assert.equal(invalid.status, 400); assert.equal((await invalid.json()).error.code, 'INVALID_INPUT');
  const absent = await agentPOST(new Request('http://localhost:4455/api/agent/v1/approve-metadata', { method: 'POST', headers }), { params: { path: ['approve-metadata'] } });
  assert.equal(absent.status, 404);
});

test('internal API targets the actual Tailscale listener, never a request-controlled host', () => {
  const previous = process.env.VIDEO_BIND_HOST;
  try {
    process.env.VIDEO_BIND_HOST = '100.80.0.7';
    assert.match(internalApiBase(), /^http:\/\/100\.80\.0\.7:\d+$/);
    process.env.VIDEO_BIND_HOST = '0.0.0.0';
    assert.match(internalApiBase(), /^http:\/\/127\.0\.0\.1:\d+$/);
  } finally {
    if (previous === undefined) delete process.env.VIDEO_BIND_HOST;
    else process.env.VIDEO_BIND_HOST = previous;
  }
});

test('MCP uploads do not require metadata approval or a mandatory metadata processor', () => {
  // A no-uploader job remains compatible, and unknown processors still fail validation.
  const options = { metadata: { reviewMetadata: true } };
  const input = validateJobInput({ sourceId: 'bilibili', sourceInput: `https://www.bilibili.com/video/${bv(1)}`, processorIds: ['metadata'], agentPrincipal: principal, options });
  assert.equal(input.agentPrincipal, principal); assert.equal(options.metadata.reviewMetadata, true);
  const channel = registerYouTubeAuthorization({ emailAddress: 'agent-test@example.test', channelId: 'UC1234567890123456789012', credentialRef: 'agent-test-fixture' });
  const publish = validateJobInput({ ...input, uploaderId: 'youtube', youtubeAuthorizationId: channel.id, options });
  assert.equal(publish.options.metadata.reviewMetadata, false);
  assert.equal(options.metadata.reviewMetadata, true);
  assert.deepEqual(validateJobInput({ ...publish, processorIds: [] }).processorIds, []);
});

test('plan is read-only, queue is atomic/idempotent, and stale or already-active sources are rejected', async () => {
  const videos = seed('101', 2);
  const before = db.prepare('SELECT total_changes() AS n').get().n;
  const plan = await call('plan_batch', { creatorId: '101', bvids: videos.map((video) => video.bvid), uploaderId: '', startAt: '2030-01-01T10:00:00Z', everyDays: 2 });
  assert.equal(plan.humanApprovalRequired, false);
  assert.equal(db.prepare('SELECT total_changes() AS n').get().n, before);
  assert.deepEqual(plan.blockers, []); assert.ok(plan.planToken);
  assert.equal(plan.batch.items[1].scheduledFor, '2030-01-03T10:00:00.000Z');
  const result = await call('queue_batch', { planToken: plan.planToken, idempotencyKey: 'queue-one' });
  assert.equal(result.batch.jobs.length, 2);
  assert.deepEqual(await call('queue_batch', { planToken: plan.planToken, idempotencyKey: 'queue-one' }), result);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM video_jobs WHERE batch_id = ?').get(result.batch.id).n, 2);
  assert.equal(db.prepare('SELECT agent_principal FROM video_jobs WHERE id = ?').get(result.batch.jobs[0].id).agent_principal, principal);
  await assert.rejects(call('queue_batch', { planToken: plan.planToken, idempotencyKey: 'queue-two' }), (error) => error.code === 'PRECONDITION_FAILED');
  await assert.rejects(call('queue_batch', { planToken: `${plan.planToken}x`, idempotencyKey: 'queue-one' }), (error) => error.code === 'STALE_WRITE');
  const [video] = seed('102');
  const stale = await call('plan_batch', { creatorId: '102', bvids: [video.bvid], uploaderId: '' });
  db.prepare("UPDATE bilibili_scraped_videos SET updated_at = 'changed' WHERE creator_id = '102'").run();
  await assert.rejects(call('queue_batch', { planToken: stale.planToken, idempotencyKey: 'stale-queue' }), (error) => error.code === 'STALE_WRITE');
});

test('creator lists paginate at 25 and atomically reject stale bulk selection without partial updates', async () => {
  const videos = seed('103', 30);
  const first = await call('list_creator_videos', { creatorId: '103' });
  const second = await call('list_creator_videos', { creatorId: '103', cursor: first.nextCursor });
  assert.equal(first.items.length, 25); assert.equal(second.items.length, 5); assert.equal(second.nextCursor, null);
  await assert.rejects(call('select_creator_videos', { creatorId: '103', idempotencyKey: 'stale-select', videos: [
    { bvid: videos[0].bvid, selected: false, ifMatch: videos[0].updatedAt }, { bvid: videos[1].bvid, selected: false, ifMatch: 'stale' },
  ] }), (error) => error.code === 'STALE_WRITE');
  assert.equal(getSavedCreatorVideo('103', videos[0].bvid).selected, true);
  const result = await call('select_creator_videos', { creatorId: '103', idempotencyKey: 'select-good', videos: [{ bvid: videos[0].bvid, selected: false, ifMatch: videos[0].updatedAt }] });
  assert.equal(result.items[0].selected, false); assert.notEqual(result.items[0].updatedAt, videos[0].updatedAt);
});

test('batch planning works without configured operator or agent tokens', async () => {
  const agent = process.env.VIDEO_AGENT_TOKEN; const operator = process.env.VIDEO_OPERATOR_TOKEN;
  try {
    delete process.env.VIDEO_AGENT_TOKEN; delete process.env.VIDEO_OPERATOR_TOKEN;
    const [video] = seed('188');
    const plan = await call('plan_batch', { creatorId: '188', bvids: [video.bvid], uploaderId: '' });
    assert.ok(plan.planToken);
    assert.equal(plan.humanApprovalRequired, false);
    const result = await call('queue_batch', { planToken: plan.planToken, idempotencyKey: 'tokenless-plan' });
    assert.equal(result.batch.jobs.length, 1);
    assert.equal(result.nextAction, 'wait');
  } finally {
    process.env.VIDEO_AGENT_TOKEN = agent; process.env.VIDEO_OPERATOR_TOKEN = operator;
  }
});

test('an explicit MCP resume clears an existing metadata approval hold', async () => {
  const id = fixtureJob();
  const job = await call('get_job', { jobId: id });
  const result = await call('retry_job', { jobId: id, ifMatch: job.updatedAt, idempotencyKey: 'resume-held-metadata' });
  assert.equal(result.status, 'queued');
  assert.equal(db.prepare('SELECT metadata_approved_by FROM video_jobs WHERE id = ?').get(id).metadata_approved_by, principal);
});

test('MCP metadata edits resume immediately and are audited without a human approval step', async () => {
  const id = fixtureJob();
  const job = await call('get_job', { jobId: id });
  const args = { jobId: id, ifMatch: job.updatedAt, idempotencyKey: 'metadata-one', title: 'A new title', description: 'New description', tags: ['video'] };
  const result = await call('propose_metadata', args);
  assert.equal(result.status, 'queued'); assert.equal(result.nextAction, 'wait');
  assert.deepEqual(await call('propose_metadata', args), result);
  await assert.rejects(call('propose_metadata', { ...args, idempotencyKey: 'metadata-stale' }), (error) => error.code === 'STALE_WRITE');
  assert.equal(db.prepare('SELECT metadata_approved_by FROM video_jobs WHERE id = ?').get(id).metadata_approved_by, principal);
  assert.ok(listAgentActions().items.some((action) => action.tool === 'approve_metadata'));
  db.prepare("UPDATE video_jobs SET status = 'done' WHERE id = ?").run(id);
});

test('worker attempts MCP publishing instead of pausing for human approval', async () => {
  const id = fixtureJob('queued', 'youtube');
  db.prepare("UPDATE video_job_steps SET status = 'ok' WHERE job_id = ?").run(id);
  db.prepare("INSERT INTO video_job_steps (job_id, step) VALUES (?, 'uploader:youtube')").run(id);
  db.prepare("UPDATE video_jobs SET scheduled_for = '', priority = 100 WHERE id = ?").run(id);
  await runNextQueuedJob();
  const row = db.prepare('SELECT status, error FROM video_jobs WHERE id = ?').get(id);
  assert.equal(row.status, 'failed'); // Fixture has no bound channel or source file.
  assert.doesNotMatch(row.error, /human|approval/i);
  assert.equal(db.prepare("SELECT status FROM video_job_steps WHERE job_id = ? AND step = 'uploader:youtube'").get(id).status, 'failed');
});

test('retry enforces max attempts for canceled jobs, cancel persists worker signal, and bulk APIs never truncate', async () => {
  const id = fixtureJob('canceled');
  db.prepare('UPDATE video_jobs SET max_attempts = 2 WHERE id = ?').run(id);
  db.prepare("UPDATE video_job_steps SET status = 'skipped' WHERE job_id = ?").run(id);
  let job = await call('get_job', { jobId: id });
  await call('retry_job', { jobId: id, ifMatch: job.updatedAt, idempotencyKey: 'retry-once' });
  db.prepare("UPDATE video_jobs SET status = 'canceled' WHERE id = ?").run(id);
  job = await call('get_job', { jobId: id });
  await assert.rejects(call('retry_job', { jobId: id, ifMatch: job.updatedAt, idempotencyKey: 'retry-twice' }), /Maximum retry/);
  db.prepare("UPDATE video_jobs SET status = 'running' WHERE id = ?").run(id);
  job = await call('get_job', { jobId: id });
  const canceled = await call('cancel_job', { jobId: id, ifMatch: job.updatedAt, idempotencyKey: 'cancel-running' });
  assert.equal(canceled.status, 'running'); assert.equal(canceled.cancellationRequested, true);
  assert.throws(() => bulkJobAction('cancel', Array.from({ length: 101 }, (_, index) => index + 1)), /at most 100/);
});

test('scan pages reuse a creator/day result, persist SQL, and do not run a scan twice', async () => {
  let scans = 0;
  const scanner = async () => { scans += 1; return { creatorId: '104', videos: [{ bvid: bv(10400), name: 'Scanned' }], total: 31, nextPage: 2 }; };
  const args = { creatorUrl: 'https://space.bilibili.com/104', idempotencyKey: 'scan-a' };
  const first = await executeOperation('scan_creator', args, principal, { scanner });
  const repeat = await executeOperation('scan_creator', { ...args, idempotencyKey: 'scan-b' }, principal, { scanner });
  assert.equal(scans, 1); assert.deepEqual(first, repeat); assert.equal(first.nextPage, 2);
  assert.equal(getSavedCreatorVideo('104', bv(10400)).sourceTitle, 'Scanned');
  await assert.rejects(executeOperation('scan_creator', { ...args, page: 2 }, principal, { scanner }), (error) => error.code === 'STALE_WRITE');
});

test('published source rows are omitted from loading and blocked from a plan', async () => {
  const [video] = seed('105');
  const job = createJob({ sourceId: 'bilibili', sourceInput: video.url });
  db.prepare("UPDATE video_records SET status = 'published' WHERE id = ?").run(job.videoRecordId);
  db.prepare("UPDATE video_jobs SET status = 'done' WHERE id = ?").run(job.id);
  assert.equal((await call('list_creator_videos', { creatorId: '105' })).items.length, 0);
  assert.equal((await call('list_creator_videos', { creatorId: '105', includeUploaded: true })).items[0].isUploaded, true);
  const plan = await call('plan_batch', { creatorId: '105', bvids: [video.bvid], uploaderId: '' });
  assert.equal(plan.planToken, null); assert.ok(plan.blockers.some((blocker) => /uploaded/.test(blocker.message)));
});

test('a Studio preset plans uploads for the signed-in Studio account without choosing an OAuth channel', async () => {
  const [video] = seed('107');
  await call('save_pipeline_preset', { presetId: 'studio-preset', name: 'Studio', processorIds: [], uploaderId: 'youtube', options: { youtube: { uploadMethod: 'studio', privacyStatus: 'private' } }, idempotencyKey: 'studio-preset' });
  const plan = await call('plan_batch', { creatorId: '107', bvids: [video.bvid], presetId: 'studio-preset', spacingMinutes: 0 });
  assert.deepEqual(plan.blockers, []);
  assert.equal(plan.batch.items[0].youtubeAuthorizationId, '');
  assert.equal(plan.batch.items[0].options.youtube.uploadMethod, 'studio');
  assert.equal(plan.batch.items[0].options.youtube.privacyStatus, 'private');
  assert.deepEqual(plan.batch.items[0].options.metadata.generationFields.filter((field) => plan.batch.items[0].options.metadata[field]?.length), [], 'saved fields are not regenerated');
  assert.ok(plan.planToken);
});

test('ambiguous channels return typed choices and MCP can retry legacy uploads without an approval gate', async () => {
  registerYouTubeAuthorization({ emailAddress: 'agent-two@example.test', channelId: 'UC2234567890123456789012', credentialRef: 'agent-test-fixture-two' });
  const [video] = seed('106');
  await assert.rejects(call('plan_batch', { creatorId: '106', bvids: [video.bvid] }), (error) => error.code === 'NEEDS_CHOICE' && error.details.options.length === 2);
  const id = fixtureJob('failed', 'youtube');
  db.prepare("UPDATE video_jobs SET agent_principal = '', processor_ids_json = '[]' WHERE id = ?").run(id);
  const job = await call('get_job', { jobId: id });
  const resumed = await call('retry_job', { jobId: id, ifMatch: job.updatedAt, idempotencyKey: 'legacy-retry' });
  assert.equal(resumed.status, 'queued');
  assert.equal(JSON.parse(db.prepare('SELECT options_json FROM video_jobs WHERE id = ?').get(id).options_json).metadata.reviewMetadata, false);
});

test('list tools omit logs and credential values; explicit log resource redacts bearer secrets', async () => {
  const id = fixtureJob('failed');
  db.prepare('UPDATE video_job_steps SET log = ? WHERE job_id = ?').run(`Authorization: Bearer ${process.env.VIDEO_AGENT_TOKEN}`, id);
  const work = await call('list_work', { state: 'failed' });
  assert.ok(work.items.length <= 25); assert.ok(!JSON.stringify(work).includes('Bearer'));
  const log = readAgentResource(`videops://job/${id}/log`);
  assert.ok(log.log.includes('[redacted]')); assert.ok(!log.log.includes(process.env.VIDEO_AGENT_TOKEN));
  await assert.rejects(call('list_work', { limit: 100 }), (error) => error.code === 'INVALID_INPUT');
});

test('catalog deletion is versioned, blocks active jobs, survives backfill, and keeps history', async () => {
  const job = createJob({ sourceId: 'bilibili', sourceInput: `https://www.bilibili.com/video/${bv(998)}`, processorIds: [], uploaderId: '' });
  const videoId = job.videoRecordId;
  const row = () => db.prepare('SELECT * FROM video_records WHERE id = ?').get(videoId);
  const input = { videoId, ifMatch: row().updated_at, idempotencyKey: 'delete-fixture' };
  await assert.rejects(call('delete_video_record', { ...input, ifMatch: 'stale' }), (e) => e.code === 'STALE_WRITE');
  await assert.rejects(call('delete_video_record', input), (e) => e.code === 'PRECONDITION_FAILED');
  db.prepare("UPDATE video_jobs SET status = 'failed' WHERE id = ?").run(job.id);
  const result = await call('delete_video_record', input);
  assert.deepEqual(result, { videoId, deleted: true });
  assert.deepEqual(await call('delete_video_record', input), result);
  assert.ok(row().deleted_at);
  assert.ok(db.prepare('SELECT id FROM video_jobs WHERE id = ?').get(job.id));
  const found = await call('search_catalog', { query: bv(998) });
  assert.ok(!found.items.some((item) => item.id === videoId));
  const { listVideoOperations } = await import('../src/lib/operations/store.js');
  assert.ok(!listVideoOperations({ query: bv(998) }).videos.some((item) => item.id === videoId));
  const { retryJob } = await import('../src/lib/pipeline/pipeline.js');
  assert.throws(() => retryJob(job.id), /deleted/);
});
