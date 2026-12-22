/**
 * The channel wall's model: one entry per YouTube account, with the work that
 * goes to it. Pure (no database, no fetch), so the browser builds it from the
 * endpoints the console already has and tests can feed it plain objects.
 *
 * An account is an API authorization, a Studio browser account, or both when
 * Studio has shown the same channel ID, or (before that check) exactly one of
 * each carries the same channel name.
 */
import { errorHeadline } from '../text/errorHeadline.js';

const USABLE = new Set(['configured', 'active']);
const nameKey = (value) => String(value || '').trim().toLowerCase();
const newestFirst = (a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));

export const WALL_STATES = {
  you: 'Needs you',
  running: 'Running',
  signin: 'Needs sign-in',
  hermes: 'With Hermes',
  queued: 'Queued',
  idle: 'Idle',
};

export function jobTitle(job, known = '') {
  const assets = [...(job.assets || [])].reverse();
  const metadata = assets.find((asset) => asset.kind === 'metadata')?.meta;
  const source = assets.find((asset) => asset.meta?.title)?.meta;
  const input = String(job.sourceInput || '').replace(/[?#].*$/, '').split(/[\\/]+/).filter(Boolean).pop();
  return metadata?.titleEn || source?.title || known || input || `Job ${job.id}`;
}

/** The step a job is on now: the running one, else the one named by the job, else the next to run. */
export function currentStep(job) {
  const steps = job.steps || [];
  return steps.find((step) => step.status === 'running')
    || steps.find((step) => step.step === job.currentStep)
    || steps.find((step) => step.status === 'pending')
    || null;
}

/** Whole-job progress, 0–100: finished steps plus the running step's share. */
export function jobProgress(job) {
  const steps = job.steps || [];
  if (!steps.length) return 0;
  const done = steps.reduce((sum, step) => sum + (['ok', 'skipped'].includes(step.status) ? 100
    : step.status === 'running' ? Math.max(0, Math.min(100, Number(step.progress) || 0)) : 0), 0);
  return Math.round(done / steps.length);
}

function emptyWork() {
  return { running: [], queued: [], you: [], hermes: [], recent: [] };
}

function readiness({ api, studio }) {
  const apiReady = Boolean(api?.enabled && USABLE.has(api.status) && api.credentialConfigured);
  return apiReady || studio?.status === 'ready';
}

function stateOf(account) {
  const { work } = account;
  if (work.you.length) return 'you';
  if (work.running.length) return 'running';
  if (!account.ready) return 'signin';
  if (work.hermes.length) return 'hermes';
  if (work.queued.length) return 'queued';
  return 'idle';
}

export function buildChannelWall({ authorizations = [], studio = null, jobs = [], attention = [] } = {}) {
  const studioAccounts = studio?.accounts || [];
  const once = (list, pick) => {
    const counts = new Map();
    for (const item of list) { const key = nameKey(pick(item)); if (key) counts.set(key, (counts.get(key) || 0) + 1); }
    return (value) => counts.get(nameKey(value)) === 1;
  };
  const uniqueApi = once(authorizations, (item) => item.channelTitle);
  const uniqueStudio = once(studioAccounts, (item) => item.channelName);
  const paired = new Set();

  // Same order as channelColorIndex() on the server, so a channel keeps its colour across the console.
  const byAge = [...authorizations].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || String(a.id).localeCompare(String(b.id)));
  const accounts = byAge.map((api, index) => {
    // Same channel ID (read from Studio by "Check channel") is certain; a unique shared name is the fallback.
    const twin = studioAccounts.find((item) => !paired.has(item.id) && item.channelId && item.channelId === api.channelId)
      || (uniqueApi(api.channelTitle) && uniqueStudio(api.channelTitle)
        ? studioAccounts.find((item) => !paired.has(item.id) && !item.channelId && nameKey(item.channelName) === nameKey(api.channelTitle)) : null);
    if (twin) paired.add(twin.id);
    return { key: `api:${api.id}`, title: api.channelTitle || api.emailAddress || api.channelId, color: index, api, studio: twin || null };
  });
  for (const item of studioAccounts) {
    if (paired.has(item.id)) continue;
    accounts.push({ key: `studio:${item.id}`, title: item.channelName || item.label, color: accounts.length, api: null, studio: item });
  }
  for (const account of accounts) {
    account.studioActive = Boolean(account.studio && account.studio.id === studio?.active);
    account.ready = readiness(account);
    account.work = emptyWork();
  }

  const byAuthorization = new Map(accounts.filter((item) => item.api).map((item) => [item.api.id, item]));
  const activeStudio = accounts.find((item) => item.studioActive) || null;
  const attentionByJob = new Map(attention.map((item) => [Number(item.jobId), item]));
  const unassigned = emptyWork();
  const seen = new Set();

  for (const raw of jobs) {
    if (raw.uploaderId !== 'youtube' || seen.has(raw.id)) continue;
    seen.add(raw.id);
    // Attention is polled separately and can lag: a job already retried is no longer a problem.
    const flag = ['failed', 'review'].includes(raw.status) ? attentionByJob.get(Number(raw.id)) : null;
    const unfinished = ['queued', 'running', 'review'].includes(raw.status) || Boolean(flag);
    // A Studio job is not pinned to an account: it goes to whichever one is in
    // use when it uploads. So only unfinished ones can be placed; the console
    // does not record which account a finished one went to.
    const owner = raw.youtubeAuthorization ? byAuthorization.get(raw.youtubeAuthorization.id)
      : raw.options?.youtube?.uploadMethod === 'studio' && unfinished ? activeStudio : null;
    const work = (owner || { work: unassigned }).work;
    const job = {
      ...raw,
      title: jobTitle(raw, flag?.title),
      headline: errorHeadline(flag?.headline || raw.error),
      nextAction: flag?.owner === 'you' ? flag.action || '' : flag?.hermes?.text || '',
    };
    if (raw.status === 'review' || flag?.owner === 'you') work.you.push(job);
    else if (flag) work.hermes.push(job);
    else if (raw.status === 'running') work.running.push(job);
    else if (raw.status === 'queued') work.queued.push(job);
    else work.recent.push(job);
  }

  for (const work of [...accounts.map((item) => item.work), unassigned]) {
    work.queued.sort((a, b) => (b.priority || 0) - (a.priority || 0)
      || String(a.scheduledFor || a.createdAt || '').localeCompare(String(b.scheduledFor || b.createdAt || '')));
    for (const key of ['running', 'you', 'hermes', 'recent']) work[key].sort(newestFirst);
  }
  for (const account of accounts) account.state = stateOf(account);
  return { accounts, unassigned };
}

export function countStates(accounts = []) {
  const counts = Object.fromEntries(Object.keys(WALL_STATES).map((state) => [state, 0]));
  for (const account of accounts) counts[account.state] += 1;
  return counts;
}

export function filterAccounts(accounts = [], { state = 'all', search = '' } = {}) {
  const query = nameKey(search);
  return accounts.filter((account) => (state === 'all' || account.state === state)
    && (!query || [account.title, account.api?.emailAddress, account.studio?.label].some((value) => nameKey(value).includes(query))));
}
