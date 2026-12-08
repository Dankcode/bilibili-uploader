import fs from 'node:fs';
import path from 'node:path';
import db from '../db/sqlite.js';
import { retryBlocker } from '../pipeline/retryPolicy.js';
import { channelsForJobs } from './channels.js';
import { errorHeadline } from '../text/errorHeadline.js';

// Failures only a person can clear. Everything else goes to Hermes first.
const OWNER_PATTERNS = [
  [/not signed in|signed into|wrong channel|verify_channel|calibrated channel/i, 'Sign the upload browser into the right channel.'],
  [/invalid_grant|reauthor|token (has )?expired|refresh token|credential/i, 'Reconnect the YouTube channel in Connections.'],
  [/cookie|login required|log in to bilibili|SESSDATA/i, 'Sign in to Bilibili again in Connections.'],
  [/video record was deleted|source (video )?(is )?(gone|unavailable|removed)/i, 'The source is gone. Cancel or delete this task.'],
];

/** Who should act on a failed job: 'you' (with what to do) or 'hermes'. */
export function classifyFailure(job) {
  const blocker = retryBlocker(job);
  if (blocker?.code === 'RECEIPT_UNSETTLED') return { owner: 'you', action: 'Press Retry and say whether the upload arrived.' };
  if (blocker?.code === 'RETRY_LIMIT') return { owner: 'you', action: `Out of retries (${blocker.attempts}/${blocker.cap}). Retry once more or cancel.` };
  for (const [pattern, action] of OWNER_PATTERNS) if (pattern.test(job.error || '')) return { owner: 'you', action };
  return { owner: 'hermes', action: '' };
}

function watchDir() {
  return path.resolve(process.env.VIDEO_WATCH_STATE_DIR || 'video-work/agent-watch');
}

function readWatchState() {
  try { return JSON.parse(fs.readFileSync(path.join(watchDir(), 'state.json'), 'utf8')); } catch { return null; }
}

/** The four-line verdict Hermes writes at the end of a report, if any. */
function readVerdict(reportFile) {
  try {
    const text = fs.readFileSync(path.resolve(watchDir(), reportFile), 'utf8');
    const output = text.split('## Agent output').pop() || '';
    const line = (key) => output.match(new RegExp(`^\\s*${key}:\\s*(.+)$`, 'mi'))?.[1]?.trim() || '';
    const verdict = { class: line('CLASS'), action: line('ACTION'), cause: line('CAUSE'), owner: line('OWNER') };
    return verdict.class ? verdict : null;
  } catch { return null; }
}

function hermesStatus(job, state) {
  if (!state) return { state: 'not_connected', text: 'Hermes watcher not set up' };
  const handled = state.handled?.[job.id];
  if (handled && handled.updatedAt === job.updated_at) {
    const verdict = handled.report ? readVerdict(handled.report) : null;
    return { state: 'checked', at: handled.at, verdict, text: verdict ? `Hermes: ${verdict.action || verdict.class}` : 'Hermes looked at it' };
  }
  if (state.pausedUntil && new Date(state.pausedUntil) > new Date()) return { state: 'waiting_tokens', until: state.pausedUntil, text: 'Hermes is out of tokens; resumes later' };
  return { state: 'queued', text: 'Sent to Hermes' };
}

/**
 * Everything on the dashboard's one attention card: failed jobs (split into
 * what Hermes is handling and what needs you) and holds waiting for approval.
 */
export function getAttention() {
  const jobs = db.prepare(`
    SELECT j.*, vr.title AS video_title FROM video_jobs j
    LEFT JOIN video_records vr ON vr.id = j.video_record_id
    WHERE (j.status = 'failed' OR (j.status = 'review' AND j.current_step IN ('review:metadata', 'review:corrections')))
      AND (vr.id IS NULL OR vr.deleted_at = '')
      AND NOT EXISTS (SELECT 1 FROM video_jobs newer WHERE COALESCE(j.video_record_id, '') != '' AND newer.video_record_id = j.video_record_id AND newer.id > j.id)
    ORDER BY j.updated_at DESC LIMIT 50
  `).all();
  const channels = channelsForJobs(jobs.map((job) => job.id));
  const state = readWatchState();
  const items = jobs.map((job) => {
    const base = {
      jobId: job.id, videoId: job.video_record_id || '', title: job.video_title || job.source_input,
      channel: channels[job.id] || null, step: job.current_step || '', updatedAt: job.updated_at,
    };
    if (job.status === 'review') {
      return { ...base, owner: 'you', headline: job.current_step === 'review:metadata' ? 'Waiting for metadata approval' : 'Waiting for subtitle corrections', action: 'Open and approve.' };
    }
    const headline = errorHeadline(job.error);
    const classified = classifyFailure(job);
    if (classified.owner === 'you') return { ...base, owner: 'you', headline, action: classified.action };
    const hermes = hermesStatus(job, state);
    // Hermes looked and handed it back: it is the owner's now.
    if (hermes.verdict && /NEEDS OWNER|CODE BUG/i.test(hermes.verdict.class)) {
      return { ...base, owner: 'you', headline, action: hermes.verdict.owner && !/^nothing$/i.test(hermes.verdict.owner) ? hermes.verdict.owner : 'Hermes could not fix this.', hermes };
    }
    return { ...base, owner: 'hermes', headline, hermes };
  });
  return {
    items,
    you: items.filter((item) => item.owner === 'you').length,
    hermes: items.filter((item) => item.owner === 'hermes').length,
    watcher: state ? { pausedUntil: state.pausedUntil || '' } : null,
  };
}
