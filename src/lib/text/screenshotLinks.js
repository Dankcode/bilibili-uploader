/**
 * Error text from the Studio screen uploader names its evidence screenshot,
 * e.g. '… within 150 s (screenshot: video-work/studio-runs/20261208-161345/
 * missing-dashboard_ready.png)'. These helpers find those paths and turn them
 * into in-app links. Client-safe (no fs).
 */
import { errorHeadline } from './errorHeadline.js';

const IMAGE_PATH = /[^\s()'"<>]*[\\/][^\s()'"<>]+\.(?:png|jpe?g|webp)/gi;
// Closing paren optional: headlines are cut at 280 characters.
const SCREENSHOT_NOTE = /\s*\(screenshots?:\s*[^)]*(?:\)|$)/gi;
export const SCREENSHOT_EVENT = 'videops:screenshot';

export function screenshotPaths(text) {
  const found = String(text || '').match(IMAGE_PATH) || [];
  return [...new Set(found)];
}

/** The error without its "(screenshot: …)" note, for one-line headlines. */
export function withoutScreenshotNote(text) {
  return String(text || '').replace(SCREENSHOT_NOTE, '');
}

export function screenshotHeadline(text) {
  return errorHeadline(withoutScreenshotNote(text));
}

/** URL of the image itself. */
export function screenshotSrc(filePath) {
  return `/api/control/pipeline/studio-runs/file?path=${encodeURIComponent(filePath)}`;
}

/** Shareable app link that opens the screenshot in the viewer. */
export function screenshotHref(filePath) {
  return `/?view=screenshots&file=${encodeURIComponent(filePath)}`;
}

/** "20261208-161345/missing-dashboard_ready.png" → run + file names. */
export function screenshotParts(filePath) {
  const parts = String(filePath || '').split(/[\\/]+/).filter(Boolean);
  return { run: parts.at(-2) || '', file: parts.at(-1) || '' };
}

/**
 * Open the in-app viewer. Returns false when no viewer is mounted on this
 * page, so the caller lets the link navigate instead.
 */
export function openScreenshot(filePath) {
  if (typeof window === 'undefined' || !window.__videopsScreenshotViewer) return false;
  window.dispatchEvent(new CustomEvent(SCREENSHOT_EVENT, { detail: { path: filePath } }));
  return true;
}
