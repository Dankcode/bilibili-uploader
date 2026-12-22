import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// A stand-in for scripts/python/studio_edit.py: answers the way the page
// editor would and logs each run, so no browser is ever opened here.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'videops-edits-'));
const runsLog = path.join(dir, 'runs.jsonl');
const fake = path.join(dir, 'fake-python.cjs');
fs.writeFileSync(fake, `
const fs = require('fs');
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
fs.appendFileSync(${JSON.stringify(runsLog)}, JSON.stringify(input) + '\\n');
const mode = process.env.FAKE_STUDIO_MODE || 'ok';
if (mode === 'busy') { console.log('STUDIO_RESULT ' + JSON.stringify({ ok: false, code: 'BUSY', error: 'busy' })); process.exit(3); }
if (input.mode === 'identify') { console.log('STUDIO_RESULT ' + JSON.stringify({ ok: true, identity: { ok: true, channelId: 'UC' + 'k'.repeat(22), channelName: 'Night Kitchen' } })); process.exit(0); }
for (const edit of input.edits || []) {
  console.log('STUDIO_EVENT ' + JSON.stringify({ id: edit.id, note: 'Opening ' + edit.remoteId + ' in Studio' }));
  const result = mode === 'wrong-channel'
    ? { id: edit.id, ok: false, status: 'failed', code: 'CHANNEL_MISMATCH', error: 'Studio is signed in to another channel' }
    : { id: edit.id, ok: true, status: edit.checkOnly ? 'checked' : 'done', before: 'old', after: edit.description, checks: [{ name: 'channel', ok: true, detail: edit.expectedChannelId }] };
  console.log('EDIT_RESULT ' + JSON.stringify(result));
}
console.log('STUDIO_RESULT ' + JSON.stringify({ ok: true, results: [] }));
`);
fs.writeFileSync(path.join(dir, 'run.sh'), `#!/bin/sh\nexec node ${fake}\n`); fs.chmodSync(path.join(dir, 'run.sh'), 0o755);
process.env.PYTHON_BIN = path.join(dir, 'run.sh');
process.env.YOUTUBE_STUDIO_ACCOUNTS_DIR = dir;
process.env.STUDIO_EDIT_BUSY_RETRY_MS = '600000';
const UC = `UC${'k'.repeat(22)}`; const UO = `UC${'o'.repeat(22)}`;
fs.writeFileSync(path.join(dir, 'accounts.json'), JSON.stringify({ active: 'kitchen', accounts: {
  kitchen: { label: 'Kitchen', status: 'ready', channelId: UC, channelName: 'Night Kitchen', createdAt: '1' },
  other: { label: 'Other', status: 'ready', channelId: UO, createdAt: '2' },
} }));

// Hermes's callback: captures what the server reports when a batch finishes.
const events = [];
const hermes = http.createServer((request, response) => { let body = ''; request.on('data', (chunk) => { body += chunk; }); request.on('end', () => { events.push(JSON.parse(body)); response.end('{}'); }); });
await new Promise((resolve) => hermes.listen(0, '127.0.0.1', resolve));
process.env.VIDEO_AGENT_CALLBACK_URL = `http://127.0.0.1:${hermes.address().port}/events`;
test.after(() => hermes.close());

const { default: db } = await import('../src/lib/db/sqlite.js');
const edits = await import('../src/lib/studio/edits.js');
const stamp = () => new Date().toISOString();
db.prepare("INSERT INTO video_records (id, title, status, created_at, updated_at) VALUES ('rec-e', 'Source title', 'published', ?, ?)").run(stamp(), stamp());
const publish = (remoteId, channelId, meta = {}) => db.prepare(`INSERT INTO video_publications (video_id, platform_id, channel_id, remote_id, url, status, metadata_json, created_at, updated_at)
  VALUES ('rec-e', 'youtube', ?, ?, '', 'published', ?, ?, ?)`).run(channelId, remoteId, JSON.stringify(meta), stamp(), stamp());
for (const id of ['aaaaaaaaaaa', 'aaaaaaaaaab', 'aaaaaaaaaac']) publish(id, UC, { title: `Title ${id}`, description: 'old' });
publish('ooooooooooo', UO, { title: 'Other video' });
publish('bbbbbbbbbbb', '');
const runs = () => (fs.existsSync(runsLog) ? fs.readFileSync(runsLog, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []);
const status = (id) => db.prepare('SELECT status FROM studio_edits WHERE id = ?').get(id).status;
const drain = async () => { while (await edits.runNextEditBatch('test-worker')) { /* until the queue is empty */ } };
const reset = () => { db.prepare('DELETE FROM studio_edits').run(); db.prepare('DELETE FROM studio_edit_batches').run(); fs.rmSync(runsLog, { force: true }); };

test('changes are refused before anything is queued when they cannot be checked', () => {
  assert.throws(() => edits.queueDescriptionEdit({ remoteId: 'bad', description: 'x' }), /11 characters/);
  assert.throws(() => edits.queueDescriptionEdit({ remoteId: 'aaaaaaaaaaa', description: 'a <b>' }), /< or >/);
  assert.throws(() => edits.queueDescriptionEdit({ remoteId: 'ccccccccccc', description: 'x' }), /no upload/);
  assert.throws(() => edits.queueDescriptionEdit({ remoteId: 'bbbbbbbbbbb', description: 'x' }), (error) => error.code === 'NO_CHANNEL');
  assert.throws(() => edits.queueDescriptionEdit({ remoteId: 'aaaaaaaaaaa', description: 'x', accountId: 'other' }), (error) => error.code === 'CHANNEL_MISMATCH');
  assert.throws(() => edits.queueDescriptionEdits([{ remoteId: 'aaaaaaaaaaa', description: 'ok' }, { remoteId: 'bbbbbbbbbbb', description: 'x' }]),
    (error) => error.problems.length === 1 && error.problems[0].remoteId === 'bbbbbbbbbbb', 'one bad item: none queued, the problem named');
  assert.equal(db.prepare('SELECT COUNT(*) c FROM studio_edits').get().c, 0);
});

test('the web side only queues; the worker runs a batch in order, one Studio session per account, and reports once', async () => {
  reset();
  const { batch, edits: queued } = edits.queueDescriptionEdits([
    { remoteId: 'aaaaaaaaaaa', description: 'One' }, { remoteId: 'aaaaaaaaaab', description: 'Two' },
    { remoteId: 'ooooooooooo', description: 'Other channel' }, { remoteId: 'aaaaaaaaaac', description: 'Three', checkOnly: true },
  ], 'operator');
  assert.equal(batch.total, 4);
  assert.ok(queued.every((item) => item.status === 'queued'), 'nothing runs in the web process');
  assert.deepEqual(queued.map((item) => item.queuePosition).sort(), [1, 2, 3, 4]);
  await drain();
  assert.deepEqual(runs().map((run) => [run.accountId, run.edits.map((item) => item.remoteId)]), [
    ['kitchen', ['aaaaaaaaaaa', 'aaaaaaaaaab']], ['other', ['ooooooooooo']], ['kitchen', ['aaaaaaaaaac']],
  ], 'oldest first; consecutive rows for one account share a session');
  const report = edits.getBatch(batch.id);
  assert.ok(report.finishedAt);
  assert.deepEqual({ saved: report.summary.saved, checked: report.summary.checked, failed: report.summary.failed }, { saved: 3, checked: 1, failed: 0 });
  assert.deepEqual(edits.unseenReports().map((item) => item.id), [batch.id]);
  edits.markReportSeen(batch.id);
  assert.equal(edits.unseenReports().length, 0);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(events.at(-1).event, 'edit_batch_finished');
  assert.equal(events.at(-1).summary.saved, 3);
  assert.equal(edits.getBatch(batch.id).reportedToAgent, true);
  assert.equal(JSON.parse(db.prepare("SELECT metadata_json FROM video_publications WHERE remote_id = 'aaaaaaaaaaa'").get().metadata_json).description, 'One');
});

test('failures are reported with who has to fix them', async () => {
  reset();
  process.env.FAKE_STUDIO_MODE = 'wrong-channel';
  const { batch } = edits.queueDescriptionEdits([{ remoteId: 'aaaaaaaaaaa', description: 'X' }]);
  await drain();
  delete process.env.FAKE_STUDIO_MODE;
  const { summary } = edits.getBatch(batch.id);
  assert.equal(summary.failed, 1);
  assert.equal(summary.needsYou, 1);
  assert.equal(summary.failures[0].code, 'CHANNEL_MISMATCH');
});

test('a busy Studio browser puts the session back, to be tried after a pause; newer text replaces waiting text', async () => {
  reset();
  process.env.FAKE_STUDIO_MODE = 'busy';
  const first = edits.queueDescriptionEdit({ remoteId: 'aaaaaaaaaaa', description: 'One' });
  assert.equal(await edits.runNextEditBatch('test-worker'), true);
  assert.equal(status(first.id), 'queued');
  assert.match(edits.listEdits({ remoteId: 'aaaaaaaaaaa' })[0].note, /upload/);
  assert.equal(await edits.runNextEditBatch('test-worker'), false, 'not retried before the pause');
  delete process.env.FAKE_STUDIO_MODE;
  const second = edits.queueDescriptionEdit({ remoteId: 'aaaaaaaaaaa', description: 'Two' });
  assert.equal(second.id, first.id, 'same row, keeps its place');
  assert.equal(second.description, 'Two');
  assert.equal(edits.getBatch(first.batchId).total, 0, 'the first batch gave the row up');
  assert.equal(edits.cancelEdit(first.id).status, 'canceled');
  assert.ok(edits.getBatch(second.batch.id).finishedAt, 'a batch whose rows were all canceled is finished');
});

test('rows a stopped worker left running are marked interrupted; live ones are left alone', () => {
  reset();
  const insert = (heartbeat) => Number(db.prepare(`INSERT INTO studio_edits (remote_id, channel_id, account_id, new_text, status, heartbeat_at, created_at, updated_at)
    VALUES ('aaaaaaaaaaa', ?, 'kitchen', 'x', 'running', ?, ?, ?)`).run(UC, heartbeat, stamp(), stamp()).lastInsertRowid);
  const stale = insert(new Date(Date.now() - 10 * 60_000).toISOString());
  const live = insert(stamp());
  assert.equal(edits.recoverStaleEdits(), 1);
  assert.equal(db.prepare('SELECT code FROM studio_edits WHERE id = ?').get(stale).code, 'INTERRUPTED');
  assert.equal(status(live), 'running');
});

test('a channel check is queued like an edit and records what Studio showed', async () => {
  reset();
  edits.checkStudioChannel('other');
  edits.checkStudioChannel('other');
  assert.equal(edits.serverState().queued, 1, 'asking twice queues one check');
  await drain();
  assert.equal(runs()[0].mode, 'identify');
  assert.equal(edits.serverState().lastCheck.channelId, UC);
});
