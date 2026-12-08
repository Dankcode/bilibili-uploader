/**
 * What the Studio screen uploader has learned (scripts/python/studio_learning.py):
 * situations it recognised and fixed, and controls it re-captured from their
 * label. Read here for the app, and forgotten on request.
 */
import fs from 'fs';
import path from 'path';

export function learnDir() {
  return path.resolve(process.cwd(), process.env.YOUTUBE_STUDIO_LEARN_DIR || 'video-work/studio-learning');
}

function storePath() {
  return path.join(learnDir(), 'learned.json');
}

function readStore() {
  try { return JSON.parse(fs.readFileSync(storePath(), 'utf8')); } catch { return { templates: {}, situations: {}, history: [] }; }
}

function writeStore(data) {
  fs.mkdirSync(learnDir(), { recursive: true });
  const temp = `${storePath()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(data, null, 2));
  fs.renameSync(temp, storePath());
}

/** A learned template image, only from <learn dir>/templates. */
export function learnedTemplateFile(name) {
  const record = readStore().templates?.[name];
  if (!record?.file) return '';
  const root = path.join(learnDir(), 'templates');
  let real;
  try { real = fs.realpathSync(record.file); } catch { return ''; }
  const rel = path.relative(fs.realpathSync(root), real);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) && real.endsWith('.png') ? real : '';
}

export function getLearning() {
  const data = readStore();
  return {
    templates: Object.entries(data.templates || {}).map(([name, record]) => ({
      name, learnedAt: record.capturedAt || '', count: record.count || 1, width: record.widthPx, height: record.heightPx,
      available: Boolean(learnedTemplateFile(name)),
    })),
    situations: Object.entries(data.situations || {}).map(([id, entry]) => ({ id, ...entry })),
    history: (data.history || []).slice(-50).reverse(),
  };
}

/** Forget a learned control (the calibrated one is used again) or a situation's record. */
export function forgetLearning({ template = '', situation = '' } = {}) {
  const data = readStore();
  const forgotten = [];
  if (template && data.templates?.[template]) {
    const file = learnedTemplateFile(template);
    if (file) fs.rmSync(file, { force: true });
    delete data.templates[template];
    forgotten.push(`template ${template}`);
  }
  if (situation && data.situations?.[situation]) {
    delete data.situations[situation];
    forgotten.push(`situation ${situation}`);
  }
  if (forgotten.length) {
    data.history = [...(data.history || []), { at: new Date().toISOString(), kind: 'forgotten', what: forgotten }].slice(-300);
    writeStore(data);
  }
  return { forgotten, ...getLearning() };
}
