import assert from 'node:assert/strict';
import test from 'node:test';
import { buildChannelWall, countStates, currentStep, filterAccounts, jobProgress, jobTitle } from '../src/lib/operations/channelWall.js';

const auth = (id, channelTitle, extra = {}) => ({ id, channelTitle, emailAddress: `${id}@example.com`, channelId: `UC${id}`, enabled: true, status: 'active', credentialConfigured: true, createdAt: `2026-01-0${id}`, ...extra });
const studioAccount = (id, channelName, extra = {}) => ({ id, label: id, channelName, status: 'ready', ...extra });
const job = (id, status, extra = {}) => ({ id, status, uploaderId: 'youtube', sourceInput: `https://example.com/video/BV${id}?p=1`, options: { youtube: { uploadMethod: 'api' } }, steps: [], assets: [], updatedAt: '2026-01-01', createdAt: '2026-01-01', ...extra });
const studioJob = (id, status) => job(id, status, { options: { youtube: { uploadMethod: 'studio' } } });

test('an API channel and a Studio account with the same name share one tile, unless the name is ambiguous', () => {
  const merged = buildChannelWall({ authorizations: [auth('1', 'Alpha')], studio: { active: 'a', accounts: [studioAccount('a', ' alpha ')] } }).accounts;
  assert.equal(merged.length, 1);
  assert.equal(merged[0].studioActive, true);
  const ambiguous = buildChannelWall({ authorizations: [auth('1', 'Alpha')], studio: { accounts: [studioAccount('a', 'Alpha'), studioAccount('b', 'Alpha')] } }).accounts;
  assert.equal(ambiguous.length, 3);
});

test('API jobs follow their authorization; unfinished Studio jobs follow the account in use', () => {
  const wall = buildChannelWall({
    authorizations: [auth('1', 'Alpha'), auth('2', 'Beta')],
    studio: { active: 'g', accounts: [studioAccount('g', 'Gamma'), studioAccount('d', 'Delta')] },
    jobs: [job(1, 'running', { youtubeAuthorization: { id: '2' } }), studioJob(2, 'queued'), studioJob(3, 'done'), job(2, 'queued'), job(9, 'queued', { uploaderId: '' })],
  });
  const at = (title) => wall.accounts.find((item) => item.title === title);
  assert.deepEqual(at('Beta').work.running.map((item) => item.id), [1]);
  assert.deepEqual(at('Gamma').work.queued.map((item) => item.id), [2]);
  assert.equal(at('Delta').work.queued.length, 0);
  assert.deepEqual(wall.unassigned.recent.map((item) => item.id), [3], 'a finished Studio job is not credited to the account in use now');
});

test('state puts what needs the owner first and keeps old failures out of it', () => {
  const bound = { youtubeAuthorization: { id: '1' } };
  const state = (jobs, attention = [], extra = {}) => buildChannelWall({ authorizations: [auth('1', 'Alpha', extra)], jobs, attention }).accounts[0].state;
  assert.equal(state([job(1, 'running', bound), job(2, 'review', bound)]), 'you');
  assert.equal(state([job(1, 'failed', bound)], [{ jobId: 1, owner: 'you' }]), 'you');
  assert.equal(state([job(1, 'failed', bound)], [{ jobId: 1, owner: 'hermes' }]), 'hermes');
  assert.equal(state([job(1, 'queued', bound)], [{ jobId: 1, owner: 'hermes' }]), 'queued', 'a retried job drops its old flag');
  assert.equal(state([job(1, 'failed', bound)]), 'idle');
  assert.equal(state([], [], { status: 'revoked' }), 'signin');
});

test('titles, current step and progress read from the job', () => {
  assert.equal(jobTitle(job(7, 'queued')), 'BV7');
  assert.equal(jobTitle(job(7, 'done', { assets: [{ kind: 'metadata', meta: { titleEn: 'English title' } }] })), 'English title');
  const running = job(1, 'running', { steps: [{ step: 'source:bilibili', status: 'ok' }, { step: 'processor:videoEditor', status: 'running', progress: 50 }] });
  assert.equal(currentStep(running).step, 'processor:videoEditor');
  assert.equal(jobProgress(running), 75);
});

test('filters combine state and search', () => {
  const { accounts } = buildChannelWall({ authorizations: [auth('1', 'Alpha'), auth('2', 'Beta', { enabled: false })] });
  assert.equal(countStates(accounts).signin, 1);
  assert.deepEqual(filterAccounts(accounts, { search: 'alp' }).map((item) => item.title), ['Alpha']);
  assert.equal(filterAccounts(accounts, { state: 'signin', search: 'alp' }).length, 0);
});

test('a Studio account pairs with the API channel whose ID Studio showed, even under another name', () => {
  const { accounts } = buildChannelWall({
    authorizations: [auth('1', 'Alpha', { channelId: 'UCsame' }), auth('2', 'Beta')],
    studio: { accounts: [studioAccount('a', 'Old name', { channelId: 'UCsame' }), studioAccount('b', 'Beta', { channelId: 'UCelse' })] },
  });
  assert.equal(accounts.find((item) => item.title === 'Alpha').studio?.id, 'a');
  assert.equal(accounts.find((item) => item.title === 'Beta').studio, null, 'a checked ID that differs beats a matching name');
});
