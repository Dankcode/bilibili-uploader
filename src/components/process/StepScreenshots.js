'use client';

import { useState } from 'react';
import { Camera } from 'lucide-react';
import { openScreenshot, screenshotHref, screenshotSrc } from '../../lib/text/screenshotLinks.js';
import styles from '../../app/page.module.css';

const LABEL = {
  missing: 'Not found on screen',
  moving: 'Kept moving',
  unverified: 'Field didn’t match',
  'wrong-channel': 'Wrong channel',
  'needs-human': 'Waiting for you',
  'upload-confirmed': 'Upload confirmed',
  'saved-content': 'Saved video check',
  'file-dialog-not-open': 'File picker didn’t open',
  'file-not-accepted': 'File not accepted',
  'upload-not-complete': 'Upload didn’t finish',
  'saved-without-link': 'Saved, link unreadable',
};

function describe(shot) {
  const label = String(shot.label || '');
  const key = Object.keys(LABEL).find((prefix) => label === prefix || label.startsWith(`${prefix}-`));
  const target = key && label.length > key.length ? label.slice(key.length + 1).replace(/_/g, ' ') : '';
  return [key ? LABEL[key] : label.replace(/[-_]/g, ' '), target].filter(Boolean).join(': ');
}

function ShotLink({ shot, children, className }) {
  return <a className={className} href={screenshotHref(shot.path)} title={shot.path} onClick={(event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
    if (openScreenshot(shot.path)) event.preventDefault();
  }}>{children}</a>;
}

/**
 * What the screen looked like when the Studio uploader saved a screenshot,
 * newest first and large, so a failed step can be diagnosed from the app.
 */
export default function StepScreenshots({ screenshots = [], failed = false }) {
  const shots = [...screenshots].reverse();
  const [missing, setMissing] = useState(() => new Set());
  if (!shots.length) return null;
  const [latest, ...older] = shots;
  const mark = (shotPath) => setMissing((current) => new Set(current).add(shotPath));
  return <figure className={`${styles.stepShots} ${failed ? styles.stepShotsFailed : ''}`}>
    <figcaption>
      <Camera size={13} aria-hidden="true" />
      <strong>{describe(latest)}</strong>
      <span>{latest.stage ? `at ${latest.stage.replace(/_/g, ' ')}` : ''}{latest.createdAt ? ` · ${new Date(latest.createdAt).toLocaleTimeString()}` : ''}</span>
    </figcaption>
    {missing.has(latest.path)
      ? <p className={styles.stepShotsMissing}>Screenshot no longer available (deleted, or saved on another machine).<br /><code>{latest.path}</code></p>
      : <ShotLink shot={latest} className={styles.stepShotsMain}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={screenshotSrc(latest.path)} alt={`Screen when the uploader stopped: ${describe(latest)}`} onError={() => mark(latest.path)} />
        <span>Click to enlarge</span>
      </ShotLink>}
    {older.length ? <div className={styles.stepShotsStrip} aria-label="Earlier screenshots">
      {older.map((shot) => <ShotLink key={shot.path} shot={shot} className={styles.stepShotsThumb}>
        {missing.has(shot.path) ? <span>gone</span> : /* eslint-disable-next-line @next/next/no-img-element */ <img src={screenshotSrc(shot.path)} alt={describe(shot)} loading="lazy" onError={() => mark(shot.path)} />}
        <small>{describe(shot)}</small>
      </ShotLink>)}
    </div> : null}
  </figure>;
}
