/**
 * Edits a published video's description by reading and driving the YouTube
 * Studio page itself, in a Firefox profile that is already signed in.
 * studio_edit.py starts that Firefox with its remote-control port and runs
 * this script against it; this script never launches a browser.
 *
 * Nothing is saved unless every check passes:
 *   1. Studio is signed in (no Google sign-in page).
 *   2. The channel Studio is signed in to is the channel the app recorded for
 *      the upload: read from Studio's own page config and its channel link,
 *      which must agree.
 *   3. The page is this video: the address and Studio's own video link.
 *   4. The title on the page matches the title the app expects.
 * After Save, the page is reloaded and the channel, video and description are
 * read again; the edit only counts as done if they all match.
 *
 * Input (stdin, JSON): { endpoint, studioUrl, mode: 'edit'|'identify', shotDir, edits: [
 *   { id, remoteId, expectedChannelId, expectedTitle, description, checkOnly, acceptTitle } ] }
 * Output: one line per result: EDIT_RESULT {...} or IDENTIFY_RESULT {...}; EDIT_EVENT lines on the way.
 */
import fs from 'node:fs';
import path from 'node:path';
import puppeteer from 'puppeteer-core';
import { descriptionProblem, normalizeText } from '../src/lib/studio/editText.js';

const SELECTORS = JSON.parse(fs.readFileSync(new URL('./studio_dom_selectors.json', import.meta.url), 'utf8'));
const WAIT_MS = Number(process.env.STUDIO_EDIT_WAIT_MS || 45000);
const emit = (tag, payload) => process.stdout.write(`${tag} ${JSON.stringify(payload)}\n`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export { descriptionProblem, normalizeText };

export class EditError extends Error {
  constructor(code, message, details = {}) { super(message); this.code = code; this.details = details; }
}

async function readPage(page) {
  return page.evaluate((sel) => {
    const first = (list) => { for (const css of list) { const node = document.querySelector(css); if (node) return node; } return null; };
    const sources = {};
    for (const key of sel.ytcfgKeys) {
      try { const value = window.ytcfg?.get?.(key) ?? window.ytcfg?.data_?.[key]; if (/^UC[\w-]{22}$/.test(value || '')) { sources.ytcfg = value; break; } } catch { /* not there */ }
    }
    if (!sources.ytcfg) {
      for (const script of document.scripts) {
        const match = (script.textContent || '').match(/"CHANNEL_ID"\s*:\s*"(UC[\w-]{22})"/);
        if (match) { sources.script = match[1]; break; }
      }
    }
    const link = first(sel.channelLink);
    const linked = link && (link.getAttribute('href') || '').match(/\/channel\/(UC[\w-]{22})/);
    if (linked) sources.channelLink = linked[1];
    const pathChannel = location.pathname.match(/\/channel\/(UC[\w-]{22})/);
    if (pathChannel) sources.address = pathChannel[1];
    const videoIds = [];
    for (const css of sel.videoLink) {
      for (const anchor of document.querySelectorAll(css)) {
        const match = (anchor.getAttribute('href') || '').match(/(?:youtu\.be\/|[?&]v=|\/video\/)([A-Za-z0-9_-]{11})/);
        if (match && !videoIds.includes(match[1])) videoIds.push(match[1]);
      }
      if (videoIds.length) break;
    }
    const title = first(sel.titleBox);
    const description = first(sel.descriptionBox);
    return {
      url: location.href,
      sources,
      channelName: (first(sel.channelName)?.textContent || '').trim(),
      videoIds,
      title: title ? title.innerText : null,
      description: description ? description.innerText : null,
    };
  }, SELECTORS);
}

/** The one channel every source on the page agrees on, or an error that says why there isn't one. */
export function channelFrom(observed) {
  const ids = [...new Set(Object.values(observed.sources || {}))];
  if (ids.length > 1) throw new EditError('CHANNEL_AMBIGUOUS', `Studio shows more than one channel (${ids.join(', ')}); nothing was changed`, { sources: observed.sources });
  if (!ids.length) throw new EditError('CHANNEL_UNKNOWN', 'Could not read which channel Studio is signed in to, so nothing was changed. Studio may have changed its page; see scripts/studio_dom_selectors.json', { url: observed.url });
  return ids[0];
}

async function openStudio(page, url) {
  await page.goto(url, { waitUntil: 'load', timeout: WAIT_MS });
  const signedOut = SELECTORS.signedOutUrl.map((pattern) => new RegExp(pattern));
  const deadline = Date.now() + WAIT_MS;
  let observed;
  while (Date.now() < deadline) {
    if (signedOut.some((pattern) => pattern.test(page.url()))) throw new EditError('NOT_SIGNED_IN', 'This browser profile is signed out of YouTube. Sign it in again from Studio accounts.');
    observed = await readPage(page);
    if (observed.description !== null && Object.keys(observed.sources).length) return observed;
    if (!url.includes('/video/') && Object.keys(observed.sources).length) return observed;
    await sleep(500);
  }
  return observed || readPage(page);
}

function checkVideo(observed, remoteId) {
  if (!new URL(observed.url).pathname.includes(`/video/${remoteId}/`)) {
    throw new EditError('VIDEO_NOT_FOUND', `Studio did not open video ${remoteId} (it showed ${observed.url}). It may belong to another channel or have been deleted.`);
  }
  if (observed.description === null) throw new EditError('FIELD_NOT_FOUND', 'Studio opened the video but its description box was not found. Studio may have changed its page; see scripts/studio_dom_selectors.json');
  if (observed.videoIds.length && !observed.videoIds.includes(remoteId)) {
    throw new EditError('VIDEO_MISMATCH', `Studio's page links to ${observed.videoIds.join(', ')}, not ${remoteId}`);
  }
}

async function setDescription(page, text) {
  const box = await (async () => { for (const css of SELECTORS.descriptionBox) { const handle = await page.$(css); if (handle) return handle; } return null; })();
  if (!box) throw new EditError('FIELD_NOT_FOUND', 'The description box went away while editing');
  await box.click();
  const inserted = await box.evaluate((node, value) => {
    node.focus();
    const range = document.createRange(); range.selectNodeContents(node);
    const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range);
    if (!value) return document.execCommand('delete', false);
    return document.execCommand('insertText', false, value);
  }, text);
  let now = await box.evaluate((node) => node.innerText);
  if (!inserted || normalizeText(now) !== normalizeText(text)) {
    // Fallback: real keystrokes, so Studio's own input handlers see every change.
    await box.click();
    await page.keyboard.down('Control'); await page.keyboard.press('a'); await page.keyboard.up('Control');
    await page.keyboard.press('Backspace');
    const lines = String(text).split('\n');
    for (const [index, line] of lines.entries()) {
      if (line) await page.keyboard.type(line);
      if (index < lines.length - 1) { await page.keyboard.down('Shift'); await page.keyboard.press('Enter'); await page.keyboard.up('Shift'); }
    }
    now = await box.evaluate((node) => node.innerText);
  }
  if (normalizeText(now) !== normalizeText(text)) throw new EditError('TEXT_NOT_SET', 'The new description did not land in Studio\'s box intact; nothing was saved');
}

async function save(page) {
  const state = () => page.evaluate((sel) => {
    for (const css of sel.saveButton) {
      const node = document.querySelector(css);
      if (!node) continue;
      const inner = node.querySelector('button');
      const disabled = node.hasAttribute('disabled') || node.getAttribute('aria-disabled') === 'true' || Boolean(inner && (inner.disabled || inner.getAttribute('aria-disabled') === 'true'));
      const toasts = sel.errorToast.flatMap((toastCss) => [...document.querySelectorAll(toastCss)]).map((toast) => toast.innerText.trim()).filter(Boolean);
      return { found: css, disabled, toasts };
    }
    return { found: '', disabled: true, toasts: [] };
  }, SELECTORS);
  let before = await state();
  for (let tries = 0; before.found && before.disabled && tries < 10; tries += 1) { await sleep(300); before = await state(); }
  if (!before.found) throw new EditError('FIELD_NOT_FOUND', 'Studio\'s Save button was not found; nothing was saved');
  if (before.disabled) throw new EditError('SAVE_FAILED', 'Studio kept Save disabled after the change, so it did not register the new text; nothing was saved');
  await (await page.$(before.found)).click();
  const deadline = Date.now() + WAIT_MS;
  while (Date.now() < deadline) {
    const now = await state();
    const failure = now.toasts.find((text) => /error|couldn.t|could not|unable|try again|not saved/i.test(text));
    if (failure) throw new EditError('SAVE_FAILED', `Studio said: ${failure}`);
    if (now.disabled) return now.toasts.at(-1) || '';
    await sleep(400);
  }
  throw new EditError('SAVE_FAILED', 'Studio did not finish saving within the wait; check the video before trying again');
}

async function shot(page, shotDir, name) {
  if (!shotDir) return '';
  try {
    fs.mkdirSync(shotDir, { recursive: true });
    const file = path.join(shotDir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${name}.png`);
    await page.screenshot({ path: file });
    return file;
  } catch { return ''; }
}

export async function editOne(page, edit, { studioUrl, shotDir, checks = [] } = {}) {
  const pass = (name, detail) => checks.push({ name, ok: true, detail });
  const problem = descriptionProblem(edit.description);
  if (problem) throw new EditError('INVALID_DESCRIPTION', problem);
  const url = `${studioUrl.replace(/\/+$/, '')}/video/${encodeURIComponent(edit.remoteId)}/edit`;
  const observed = await openStudio(page, url);
  const channelId = channelFrom(observed);
  if (channelId !== edit.expectedChannelId) {
    throw new EditError('CHANNEL_MISMATCH', `Studio is signed in to channel ${observed.channelName || ''} (${channelId}), but this video was uploaded to ${edit.expectedChannelId}; nothing was changed`, { channelId, channelName: observed.channelName });
  }
  pass('channel', `${observed.channelName || 'Channel'} (${channelId}), read from ${Object.keys(observed.sources).join(' and ')}`);
  checkVideo(observed, edit.remoteId);
  pass('video', observed.videoIds.length ? `Studio's link points to ${edit.remoteId}` : `Studio opened /video/${edit.remoteId}`);
  if (edit.expectedTitle && normalizeText(observed.title) !== normalizeText(edit.expectedTitle)) {
    if (!edit.acceptTitle) throw new EditError('TITLE_MISMATCH', `The title on YouTube is “${normalizeText(observed.title)}”, but the app expects “${normalizeText(edit.expectedTitle)}”. Check it is the right video, then confirm to edit anyway.`, { observedTitle: observed.title });
    checks.push({ name: 'title', ok: true, detail: 'Different from the app\'s title; you confirmed this video' });
  } else pass('title', edit.expectedTitle ? 'Matches the app' : 'The app has no title to compare');
  const identity = { channelId, channelName: observed.channelName };
  const base = { id: edit.id, remoteId: edit.remoteId, identity, title: observed.title, before: observed.description, checks };
  if (normalizeText(observed.description) === normalizeText(edit.description)) return { ...base, ok: true, status: 'noop', after: observed.description };
  if (edit.checkOnly) return { ...base, ok: true, status: 'checked' };

  await setDescription(page, edit.description);
  pass('typed', 'New text is in the description box');
  const toast = await save(page);
  pass('saved', toast || 'Studio saved the change');

  const again = await openStudio(page, url);
  if (channelFrom(again) !== edit.expectedChannelId) throw new EditError('VERIFY_FAILED', 'After saving, Studio showed a different channel; check the video by hand');
  checkVideo(again, edit.remoteId);
  if (normalizeText(again.description) !== normalizeText(edit.description)) {
    throw new EditError('VERIFY_FAILED', 'After reloading, the description on YouTube is not the new text; check the video by hand', { after: again.description });
  }
  pass('reloaded', 'Reloaded Studio: same channel, same video, new description');
  return { ...base, ok: true, status: 'done', after: again.description, shot: await shot(page, shotDir, `${edit.remoteId}-done`) };
}

async function main() {
  const input = JSON.parse(fs.readFileSync(0, 'utf8'));
  const browser = await puppeteer.connect({ browserWSEndpoint: input.endpoint, protocol: 'webDriverBiDi' });
  try {
    const page = (await browser.pages())[0] || await browser.newPage();
    page.on('dialog', (dialog) => dialog.accept().catch(() => {}));
    if (input.mode === 'identify') {
      try {
        const observed = await openStudio(page, input.studioUrl);
        emit('IDENTIFY_RESULT', { ok: true, channelId: channelFrom(observed), channelName: observed.channelName });
      } catch (error) {
        emit('IDENTIFY_RESULT', { ok: false, code: error.code || 'FAILED', error: error.message, shot: await shot(page, input.shotDir, 'identify-failed') });
      }
      return;
    }
    for (const edit of input.edits || []) {
      emit('EDIT_EVENT', { id: edit.id, note: `Opening ${edit.remoteId} in Studio` });
      // Shared with editOne, so a refusal still lists the checks that passed before it.
      const checks = [];
      try {
        emit('EDIT_RESULT', await editOne(page, edit, { ...input, checks }));
      } catch (error) {
        emit('EDIT_RESULT', { id: edit.id, remoteId: edit.remoteId, ok: false, status: 'failed', code: error.code || 'FAILED', error: error.message, ...error.details, checks, shot: await shot(page, input.shotDir, `${edit.remoteId}-failed`) });
      }
    }
  } finally {
    await browser.disconnect();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => { emit('EDIT_FATAL', { error: error.message }); process.exit(1); });
}
