/**
 * Evidence screenshots the YouTube Studio screen uploader saves on every run
 * (missing-<control>.png, needs-human-*.png, upload-confirmed.png …), one
 * folder per run: <YOUTUBE_STUDIO_RUN_DIR>/<YYYYMMDD-HHMMSS>/<label>.png.
 *
 * Everything here is confined to that one folder: paths from error text or
 * the browser are resolved, symlinks followed, and anything that lands
 * outside it is refused.
 */
import fs from 'fs';
import path from 'path';

const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_RUNS = 500;

export function studioRunsRoot() {
  return path.resolve(process.cwd(), process.env.YOUTUBE_STUDIO_RUN_DIR || 'video-work/studio-runs');
}

function studioLockPath() {
  return path.resolve(process.cwd(), process.env.YOUTUBE_STUDIO_LOCK || 'video-work/studio-uploader.lock');
}

export function imageContentType(filePath) {
  return IMAGE_TYPES[path.extname(filePath).toLowerCase()] || '';
}

function realRoot() {
  try { return fs.realpathSync(studioRunsRoot()); } catch { return studioRunsRoot(); }
}

function inside(parent, child) {
  const rel = path.relative(parent, child);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** `<run>/<file>` relative to the root, or '' when `value` is not one. */
function relativeKey(value) {
  const parts = String(value || '').split(/[\\/]+/).filter(Boolean);
  if (parts.length !== 2 || !parts.every((part) => NAME.test(part))) return '';
  return parts.join('/');
}

/**
 * Resolve a screenshot path as it appears in an error ("video-work/studio-runs/
 * 20261208-161345/missing-dashboard_ready.png", absolute, or "<run>/<file>")
 * to a real image file inside the runs folder. Returns '' otherwise.
 */
export function resolveStudioScreenshot(value) {
  const text = String(value || '').trim();
  if (!text || text.includes('\0')) return '';
  const root = realRoot();
  const candidates = [];
  const key = relativeKey(text);
  if (key) candidates.push(path.join(root, key));
  candidates.push(path.resolve(process.cwd(), text));
  // The helper may have run from another working directory: fall back to the
  // last two segments (<run>/<file>) under this app's runs folder.
  const tail = relativeKey(text.split(/[\\/]+/).filter(Boolean).slice(-2).join('/'));
  if (tail) candidates.push(path.join(root, tail));
  for (const candidate of candidates) {
    let real;
    try { real = fs.realpathSync(candidate); } catch { continue; }
    if (!inside(root, real) || !imageContentType(real)) continue;
    try { if (fs.statSync(real).isFile()) return real; } catch { /* vanished */ }
  }
  return '';
}

function runInProgress() {
  return fs.existsSync(studioLockPath());
}

export function listStudioRuns() {
  const root = realRoot();
  if (!fs.existsSync(root)) return { root: path.relative(process.cwd(), root) || root, runs: [], totalBytes: 0, totalFiles: 0, uploading: runInProgress() };
  const runs = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !NAME.test(entry.name)) continue;
    const dir = path.join(root, entry.name);
    const files = [];
    let bytes = 0;
    let latest = 0;
    for (const file of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!file.isFile() || !NAME.test(file.name)) continue;
      const stat = fs.statSync(path.join(dir, file.name));
      bytes += stat.size;
      latest = Math.max(latest, stat.mtimeMs);
      files.push({
        name: file.name,
        path: `${entry.name}/${file.name}`,
        bytes: stat.size,
        modifiedAt: new Date(stat.mtimeMs).toISOString(),
        image: Boolean(imageContentType(file.name)),
        kind: file.name.replace(/\.[^.]+$/, '').split('-')[0],
      });
    }
    const stat = fs.statSync(dir);
    files.sort((a, b) => a.modifiedAt.localeCompare(b.modifiedAt));
    runs.push({
      name: entry.name,
      startedAt: startedAtFromName(entry.name) || new Date(stat.mtimeMs).toISOString(),
      modifiedAt: new Date(Math.max(latest, stat.mtimeMs)).toISOString(),
      bytes,
      files,
      outcome: runOutcome(files),
    });
  }
  runs.sort((a, b) => b.name.localeCompare(a.name));
  const uploading = runInProgress();
  if (uploading && runs[0]) runs[0].active = true;
  return {
    root: path.relative(process.cwd(), root) || root,
    runs: runs.slice(0, MAX_RUNS),
    totalBytes: runs.reduce((sum, run) => sum + run.bytes, 0),
    totalFiles: runs.reduce((sum, run) => sum + run.files.length, 0),
    uploading,
  };
}

function startedAtFromName(name) {
  const match = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/.exec(name);
  if (!match) return '';
  const [, y, mo, d, h, mi, s] = match.map(Number);
  // The helper names runs in the worker's local time.
  return new Date(y, mo - 1, d, h, mi, s).toISOString();
}

/** failed | needs_human | uploaded | unknown, from the file labels the helper uses. */
function runOutcome(files) {
  const labels = files.map((file) => file.name);
  if (labels.some((name) => /^(missing|moving|unverified|wrong|file-|upload-not|saved-without)/.test(name))) return 'failed';
  if (labels.some((name) => name.startsWith('upload-confirmed'))) return 'uploaded';
  if (labels.some((name) => name.startsWith('needs-human'))) return 'needs_human';
  return 'unknown';
}

/**
 * Delete whole runs and/or single files. `olderThanDays` adds every run
 * started before that age. The newest run is kept while an upload holds the
 * Studio lock, so a live run never loses its folder.
 */
export function deleteStudioEntries({ runs = [], files = [], olderThanDays = null } = {}) {
  const root = realRoot();
  const listing = listStudioRuns();
  const protectedRun = listing.uploading ? listing.runs[0]?.name : '';
  const runNames = new Set((Array.isArray(runs) ? runs : []).map(String));
  const days = Number(olderThanDays);
  if (olderThanDays !== null && olderThanDays !== undefined && Number.isFinite(days) && days >= 0) {
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
    for (const run of listing.runs) if (new Date(run.modifiedAt).getTime() < cutoff) runNames.add(run.name);
  }
  const deleted = { runs: [], files: [], bytes: 0 };
  const skipped = [];
  for (const name of runNames) {
    if (!NAME.test(name)) { skipped.push({ path: name, reason: 'invalid name' }); continue; }
    if (name === protectedRun) { skipped.push({ path: name, reason: 'upload in progress' }); continue; }
    const dir = path.join(root, name);
    let real;
    try { real = fs.realpathSync(dir); } catch { skipped.push({ path: name, reason: 'not found' }); continue; }
    if (!inside(root, real) || !fs.statSync(real).isDirectory()) { skipped.push({ path: name, reason: 'outside the runs folder' }); continue; }
    const bytes = listing.runs.find((run) => run.name === name)?.bytes || 0;
    fs.rmSync(real, { recursive: true, force: true });
    deleted.runs.push(name);
    deleted.bytes += bytes;
  }
  for (const value of Array.isArray(files) ? files : []) {
    const key = relativeKey(value);
    if (!key) { skipped.push({ path: String(value), reason: 'invalid path' }); continue; }
    const [run] = key.split('/');
    if (runNames.has(run) && deleted.runs.includes(run)) continue;
    if (run === protectedRun) { skipped.push({ path: key, reason: 'upload in progress' }); continue; }
    let real;
    try { real = fs.realpathSync(path.join(root, key)); } catch { skipped.push({ path: key, reason: 'not found' }); continue; }
    if (!inside(root, real) || !fs.statSync(real).isFile()) { skipped.push({ path: key, reason: 'outside the runs folder' }); continue; }
    deleted.bytes += fs.statSync(real).size;
    fs.unlinkSync(real);
    deleted.files.push(key);
    // Drop the run folder once its last file is gone.
    const dir = path.dirname(real);
    try { if (!fs.readdirSync(dir).length) fs.rmdirSync(dir); } catch { /* keep it */ }
  }
  return { deleted, skipped };
}
