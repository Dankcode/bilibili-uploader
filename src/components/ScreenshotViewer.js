'use client';

import { useCallback, useEffect, useState } from 'react';
import { ExternalLink, FolderOpen, Trash2, X } from 'lucide-react';
import { SCREENSHOT_EVENT, screenshotParts, screenshotSrc } from '../lib/text/screenshotLinks.js';
import styles from '../app/page.module.css';

/**
 * App-wide lightbox for uploader screenshots. Mounted once in the dashboard;
 * links anywhere open it through `openScreenshot(path)`, and
 * `/?view=screenshots&file=<path>` opens it on load.
 */
export default function ScreenshotViewer({ initialPath = '', onShowRun, onDeleted }) {
  const [current, setCurrent] = useState(initialPath);
  const [failed, setFailed] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => { if (initialPath) setCurrent(initialPath); }, [initialPath]);

  useEffect(() => {
    window.__videopsScreenshotViewer = true;
    const open = (event) => setCurrent(String(event.detail?.path || ''));
    window.addEventListener(SCREENSHOT_EVENT, open);
    return () => { window.__videopsScreenshotViewer = false; window.removeEventListener(SCREENSHOT_EVENT, open); };
  }, []);

  useEffect(() => { setFailed(false); setConfirming(false); setError(''); }, [current]);

  const close = useCallback(() => {
    setCurrent('');
    const url = new URL(window.location.href);
    if (url.searchParams.has('file')) { url.searchParams.delete('file'); window.history.replaceState(null, '', url); }
  }, []);

  useEffect(() => {
    if (!current) return undefined;
    const onKey = (event) => { if (event.key === 'Escape') close(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [current, close]);

  if (!current) return null;
  const { run, file } = screenshotParts(current);
  const src = screenshotSrc(current);

  async function remove() {
    setBusy(true);
    setError('');
    try {
      const response = await fetch('/api/control/pipeline/studio-runs', {
        method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ files: [`${run}/${file}`] }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || 'Could not delete the screenshot');
      if (payload.skipped?.length) throw new Error(`Not deleted: ${payload.skipped[0].reason}`);
      onDeleted?.(payload);
      close();
    } catch (deleteError) {
      setError(deleteError.message);
    } finally {
      setBusy(false);
    }
  }

  return <div className={styles.screenshotOverlay} role="dialog" aria-modal="true" aria-label={`Screenshot ${file}`} onMouseDown={(event) => event.target === event.currentTarget && close()}>
    <div className={styles.screenshotDialog}>
      <header className={styles.screenshotHeader}>
        <div><span className={styles.eyebrow}>Studio run {run}</span><strong>{file}</strong></div>
        <div className={styles.screenshotActions}>
          {onShowRun && run ? <button type="button" className={styles.toolbarButton} onClick={() => { onShowRun(run); close(); }}><FolderOpen size={13} />All files of this run</button> : null}
          <a className={styles.toolbarButton} href={src} target="_blank" rel="noreferrer"><ExternalLink size={13} />Full size</a>
          {!failed && (confirming
            ? <><button type="button" className={styles.dangerButton} disabled={busy} onClick={remove}><Trash2 size={13} />{busy ? 'Deleting…' : 'Delete for good'}</button><button type="button" className={styles.toolbarButton} disabled={busy} onClick={() => setConfirming(false)}>Cancel</button></>
            : <button type="button" className={styles.toolbarButton} onClick={() => setConfirming(true)}><Trash2 size={13} />Delete</button>)}
          <button type="button" className={styles.iconButton} onClick={close} aria-label="Close screenshot"><X size={16} /></button>
        </div>
      </header>
      {error ? <p className={styles.inlineError} role="alert">{error}</p> : null}
      <div className={styles.screenshotStage}>
        {failed
          ? <p className={styles.screenshotMissing}>This screenshot isn’t available. It was deleted, or it was saved on a machine this app can’t read.<br /><code>{current}</code></p>
          // eslint-disable-next-line @next/next/no-img-element
          : <img src={src} alt={`Screen when ${file.replace(/\.[^.]+$/, '').replace(/[-_]/g, ' ')} was saved`} onError={() => setFailed(true)} />}
      </div>
    </div>
  </div>;
}
