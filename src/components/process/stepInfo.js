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

/**
 * The line of an error worth reading first. Python failures put the cause on
 * the last line after pages of warnings and traceback; the full text stays in
 * the step log, so the inspector does not show it twice.
 */
export function errorHeadline(text) {
  const full = String(text || '').trim();
  let headline = full;
  if (/Traceback|warnings\.warn|FutureWarning/.test(full)) {
    // Last "SomethingError: message" in the text is the actual cause.
    const matches = [...full.matchAll(/(?:^|[\s.(])([A-Z][A-Za-z_]*(?:Error|Exception)): /g)];
    if (matches.length) headline = full.slice(matches.at(-1).index).trim().replace(/^[\s.(]/, '');
    // Only warnings survived (the log was cut short): keep the lead-in, e.g. "Python script exited with code 1".
    else headline = full.split(/\s*(?:\n|Error: \/)/)[0];
  }
  headline = headline.split('\n').map((line) => line.trim()).filter(Boolean).join(' ');
  return headline.length > 280 ? `${headline.slice(0, 277)}…` : headline;
}
