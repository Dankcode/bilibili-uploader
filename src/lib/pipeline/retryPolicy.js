import db from '../db/sqlite.js';
import { resolveUploadMethod } from '../youtube/uploadMethod.js';

function parseJson(value, fallback) {
  try { return JSON.parse(value || ''); } catch { return fallback; }
}

/**
 * Why Retry would fail right now, or null. The console asks this before it
 * draws the button and the server checks it again before it queues, so a
 * retry that cannot work never burns an attempt.
 *
 *   RETRY_LIMIT        — attempts used up; an operator may go one past the cap
 *   RECEIPT_UNSETTLED  — an earlier upload was sent but never confirmed and this
 *                        upload method cannot check YouTube itself; a person
 *                        must say whether it arrived before anything re-uploads
 */
export function retryBlocker(jobOrId) {
  const job = typeof jobOrId === 'object' && jobOrId ? jobOrId : db.prepare('SELECT * FROM video_jobs WHERE id = ?').get(jobOrId);
  if (!job || !['failed', 'canceled'].includes(job.status)) return null;
  const cap = job.max_attempts || 3;
  const attempts = db.prepare('SELECT MAX(attempt) AS attempts FROM video_job_steps WHERE job_id = ?').get(job.id)?.attempts || 1;
  const failedStep = db.prepare("SELECT id, step FROM video_job_steps WHERE job_id = ? AND status != 'ok' ORDER BY id ASC LIMIT 1").get(job.id);
  if (failedStep?.step?.startsWith('uploader:')) {
    const destinationId = failedStep.step.split(':')[1];
    let method = 'api';
    try { method = destinationId === 'youtube' ? resolveUploadMethod(parseJson(job.options_json, {}).youtube || {}) : 'api'; } catch { method = 'api'; }
    const receipt = method === 'api' ? null : db.prepare("SELECT id, state, title, updated_at FROM upload_receipts WHERE job_id = ? AND step_id = ? AND state = 'sent' ORDER BY id DESC LIMIT 1").get(job.id, failedStep.id);
    if (receipt) {
      return {
        code: 'RECEIPT_UNSETTLED',
        message: `Upload attempt #${receipt.id} was sent but never confirmed. Say whether it reached ${destinationId} (paste its URL) or never arrived, then retry.`,
        receipt: { id: receipt.id, title: receipt.title || '', updatedAt: receipt.updated_at || '' },
        attempts, cap,
      };
    }
  }
  if (attempts >= cap) {
    return { code: 'RETRY_LIMIT', message: `Maximum retry count reached (${attempts} of ${cap}). An operator can allow one more attempt.`, attempts, cap };
  }
  return null;
}


/**
 * An upload step at or after `fromStepId` whose last attempt was sent but never
 * confirmed, by a method that cannot check the channel itself. Re-running
 * through it would risk a second copy, so a person settles it first.
 */
export function unsettledReceiptFrom(job, fromStepId) {
  let method = 'api';
  try { method = resolveUploadMethod(parseJson(job.options_json, {}).youtube || {}); } catch { method = 'api'; }
  const rows = db.prepare("SELECT id, step FROM video_job_steps WHERE job_id = ? AND id >= ? AND step LIKE 'uploader:%' ORDER BY id").all(job.id, fromStepId);
  for (const step of rows) {
    const destinationId = step.step.split(':')[1];
    if (destinationId === 'youtube' && method === 'api') continue;
    const receipt = db.prepare("SELECT id, title, updated_at FROM upload_receipts WHERE job_id = ? AND step_id = ? AND state = 'sent' ORDER BY id DESC LIMIT 1").get(job.id, step.id);
    if (receipt) return { id: receipt.id, title: receipt.title || '', updatedAt: receipt.updated_at || '', destinationId };
  }
  return null;
}

/** Whether a step's upload already reached the destination (a re-run will not upload it again). */
export function confirmedUpload(jobId, stepId) {
  const row = db.prepare("SELECT id, url, remote_id FROM upload_receipts WHERE job_id = ? AND step_id = ? AND state = 'confirmed' ORDER BY id DESC LIMIT 1").get(jobId, stepId);
  return row ? { receiptId: row.id, url: row.url || '', remoteId: row.remote_id || '' } : null;
}
