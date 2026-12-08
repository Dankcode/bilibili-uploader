import db from '../db/sqlite.js';
import { resolveUploadMethod } from '../youtube/uploadMethod.js';

function parseJson(value, fallback) {
  try { return JSON.parse(value || ''); } catch { return fallback; }
}

/**
 * Which YouTube channel a job uploads (or uploaded) to, in one shape the whole
 * console shows the same way:
 *   { kind: 'api', id, title }   an authorized channel
 *   { kind: 'studio', id: 'studio', title: 'Studio browser' }  whichever channel
 *                                 the upload machine's browser is signed in to
 *   null                          no upload step
 */
let colorCache = { at: 0, map: {} };
/** Each authorized channel's palette slot, in the order channels were connected, so colours never collide below 8 channels. */
export function channelColorIndex(channelId) {
  if (Date.now() - colorCache.at > 30_000) {
    const rows = db.prepare('SELECT channel_id FROM youtube_authorizations ORDER BY created_at, id').all();
    colorCache = { at: Date.now(), map: Object.fromEntries(rows.map((row, index) => [row.channel_id, index])) };
  }
  return colorCache.map[channelId] ?? null;
}

export function apiChannel(id, title) {
  return { kind: 'api', id, title, color: channelColorIndex(id) };
}

export function channelForJob(job) {
  if (!job || job.uploader_id !== 'youtube') return null;
  const bound = db.prepare(`
    SELECT ya.channel_id, ya.channel_title, ya.email_address FROM youtube_upload_bindings b
    JOIN youtube_authorizations ya ON ya.id = b.authorization_id WHERE b.job_id = ?
  `).get(job.id);
  if (bound) return apiChannel(bound.channel_id, bound.channel_title || bound.email_address || bound.channel_id);
  let method = 'api';
  try { method = resolveUploadMethod(parseJson(job.options_json, {}).youtube || {}); } catch { method = 'api'; }
  if (method !== 'api') return { kind: 'studio', id: 'studio', title: process.env.YOUTUBE_STUDIO_CHANNEL_LABEL || 'Studio browser' };
  return { kind: 'api', id: '', title: 'No channel chosen' };
}

/** Channels for many jobs at once, keyed by job id. */
export function channelsForJobs(jobIds = []) {
  const ids = [...new Set(jobIds.filter(Boolean).map(Number))];
  if (!ids.length) return {};
  const jobs = db.prepare(`SELECT id, uploader_id, options_json FROM video_jobs WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids);
  return Object.fromEntries(jobs.map((job) => [job.id, channelForJob(job)]));
}
