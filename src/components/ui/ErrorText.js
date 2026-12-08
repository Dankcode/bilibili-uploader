'use client';

import { Camera } from 'lucide-react';
import { openScreenshot, screenshotHeadline, screenshotHref, screenshotParts, screenshotPaths } from '../../lib/text/screenshotLinks.js';
import styles from '../../app/page.module.css';

/** Link that opens a run screenshot in the in-app viewer (or the app page, in a new tab). */
export function ScreenshotLink({ path: filePath, label = 'View screenshot' }) {
  const { file } = screenshotParts(filePath);
  return <a
    className={styles.screenshotLink}
    href={screenshotHref(filePath)}
    title={`Open ${file || filePath}`}
    onClick={(event) => {
      event.stopPropagation(); // rows and cards around it have their own click
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
      if (openScreenshot(filePath)) event.preventDefault();
    }}
  ><Camera size={12} aria-hidden="true" />{label}</a>;
}

/**
 * One-line error headline with any screenshot it names turned into links.
 * Use inside plain text containers only — not inside a <button>.
 */
export default function ErrorText({ text, as: Tag = 'span', className = '', title }) {
  if (!text) return null;
  const shots = screenshotPaths(text);
  return <Tag className={className} title={title ?? String(text)}>
    {screenshotHeadline(text)}
    {shots.map((shot, index) => <ScreenshotLink key={shot} path={shot} label={shots.length > 1 ? `Screenshot ${index + 1}` : 'View screenshot'} />)}
  </Tag>;
}
