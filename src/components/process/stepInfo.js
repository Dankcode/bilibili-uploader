/**
 * Plain-language text for each pipeline step: what it does, and what running
 * the process again from it will redo. Keyed by role:adapterId, with a fallback
 * per role so a new adapter still gets a sensible description.
 */
const STEPS = {
  'source:bilibili': ['Downloads from Bilibili at best quality.', 'Downloads again, then the later steps.'],
  'source:douyin': ['Downloads from Douyin.', 'Downloads again, then the later steps.'],
  'source:localFile': ['Uses your file.', 'Rereads the file, then the later steps.'],
  'source:library': ['Uses a saved library video.', 'Restarts from the saved video, then the later steps.'],
  'processor:videoEditor': ['Removes watermarks, translates on-screen text, adds subtitles; checks quality.', 'Re-edits from the download, then the later steps.'],
  'processor:metadata': ['Writes title, description and tags. Pauses for review if on.', 'Rewrites metadata, then the later steps.'],
  'uploader:youtube': ['Uploads to YouTube. Never posts twice.', 'Uploads again, or reuses the video if it’s already there.'],
};
const ROLE_FALLBACK = {
  source: ['Gets the video.', 'Gets the video again, then the later steps.'],
  processor: ['Processes the video.', 'Redoes this and the later steps.'],
  uploader: ['Publishes the video.', 'Uploads again, no duplicates.'],
};

export function stepDescription(node) {
  return (STEPS[`${node.role}:${node.adapterId}`] || ROLE_FALLBACK[node.role] || ['', ''])[0];
}
export function rerunDescription(node) {
  return (STEPS[`${node.role}:${node.adapterId}`] || ROLE_FALLBACK[node.role] || ['', 'Redoes this and the later steps.'])[1];
}

export function humanDuration(node) {
  if (!node.startedAt) return '';
  const end = node.finishedAt ? new Date(node.finishedAt) : new Date();
  const seconds = Math.max(0, Math.round((end - new Date(node.startedAt)) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m ${seconds % 60}s` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export const STATUS_TEXT = { ok: 'Finished', failed: 'Failed', skipped: 'Skipped', running: 'Running', pending: 'Not run yet', review: 'Waiting for review' };

export { errorHeadline } from '../../lib/text/errorHeadline.js';
