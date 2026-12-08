'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { RefreshCw, Trash2 } from 'lucide-react';
import { openScreenshot, screenshotSrc } from '../lib/text/screenshotLinks.js';
import StudioLearning from './StudioLearning';
import styles from '../app/page.module.css';

const OUTCOME = {
  failed: ['Failed', styles.statusDanger],
  needs_human: ['Needed you', styles.statusWarn],
  uploaded: ['Uploaded', styles.statusOk],
  unknown: ['Other', styles.statusMuted],
};

function size(bytes) {
  if (!bytes) return '0 KB';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function when(iso) {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString();
}

/**
 * Screenshots the YouTube Studio screen uploader saved, one card per run.
 * Pick runs or single files and delete them; nothing here is used again by
 * the uploader, so everything is safe to remove once you've looked at it.
 */
export default function StudioRuns({ focusRun = '', refreshKey = 0 }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(false);
  const [selectedRuns, setSelectedRuns] = useState(() => new Set());
  const [selectedFiles, setSelectedFiles] = useState(() => new Set());
  const [filter, setFilter] = useState('all');
  const [olderThan, setOlderThan] = useState(7);
  const [confirm, setConfirm] = useState(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const response = await fetch('/api/control/pipeline/studio-runs', { cache: 'no-store' });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || 'Could not load the run screenshots');
      setData(payload);
      setError('');
    } catch (loadError) {
      setError(loadError.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load, refreshKey]);

  useEffect(() => {
    if (!focusRun || !data) return;
    document.getElementById(`studio-run-${focusRun}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [focusRun, data]);

  const runs = useMemo(() => (data?.runs || []).filter((run) => filter === 'all' || run.outcome === filter), [data, filter]);
  const counts = useMemo(() => (data?.runs || []).reduce((acc, run) => ({ ...acc, [run.outcome]: (acc[run.outcome] || 0) + 1 }), {}), [data]);

  const toggle = (setter, key) => setter((current) => {
    const next = new Set(current);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });

  const selection = useMemo(() => {
    const all = data?.runs || [];
    let bytes = 0;
    for (const run of all) {
      if (selectedRuns.has(run.name)) { bytes += run.bytes; continue; }
      for (const file of run.files) if (selectedFiles.has(file.path)) bytes += file.bytes;
    }
    const looseFiles = [...selectedFiles].filter((key) => !selectedRuns.has(key.split('/')[0]));
    return { runs: [...selectedRuns], files: looseFiles, bytes };
  }, [data, selectedRuns, selectedFiles]);

  const olderMatch = useMemo(() => {
    const cutoff = Date.now() - Number(olderThan) * 24 * 60 * 60 * 1000;
    const matching = (data?.runs || []).filter((run) => !run.active && new Date(run.modifiedAt).getTime() < cutoff);
    return { count: matching.length, bytes: matching.reduce((sum, run) => sum + run.bytes, 0) };
  }, [data, olderThan]);

  async function remove(body, label) {
    setBusy(true);
    setNotice('');
    setError('');
    try {
      const response = await fetch('/api/control/pipeline/studio-runs', {
        method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || 'Could not delete');
      setData(payload);
      setSelectedRuns(new Set());
      setSelectedFiles(new Set());
      const { deleted, skipped = [] } = payload;
      const parts = [];
      if (deleted.runs.length) parts.push(`${deleted.runs.length} run${deleted.runs.length === 1 ? '' : 's'}`);
      if (deleted.files.length) parts.push(`${deleted.files.length} file${deleted.files.length === 1 ? '' : 's'}`);
      setNotice(`${label}: deleted ${parts.join(' and ') || 'nothing'} (${size(deleted.bytes)} freed).${skipped.length ? ` Kept ${skipped.length}: ${[...new Set(skipped.map((item) => item.reason))].join(', ')}.` : ''}`);
    } catch (deleteError) {
      setError(deleteError.message);
    } finally {
      setBusy(false);
      setConfirm(null);
    }
  }

  const confirmBar = (key, text, body, label) => (confirm === key
    ? <span className={styles.studioRunsConfirm}>{text}<button type="button" className={styles.dangerButton} disabled={busy} onClick={() => remove(body, label)}><Trash2 size={13} />{busy ? 'Deleting…' : 'Delete for good'}</button><button type="button" className={styles.toolbarButton} disabled={busy} onClick={() => setConfirm(null)}>Cancel</button></span>
    : null);

  return <section className={styles.studioRuns}>
    <header className={styles.studioRunsHeader}>
      <div>
        <strong>{data ? `${data.runs.length} run${data.runs.length === 1 ? '' : 's'} · ${data.totalFiles} files · ${size(data.totalBytes)}` : 'Loading…'}</strong>
        <small>Saved by the YouTube Studio screen uploader in <code>{data?.root || 'video-work/studio-runs'}</code>. The uploader never reads them again, so delete any you’ve finished with.{data?.uploading ? ' An upload is running now; its folder is kept.' : ''}</small>
      </div>
      <button type="button" className={styles.toolbarButton} onClick={load} disabled={loading}><RefreshCw size={13} />{loading ? 'Loading…' : 'Refresh'}</button>
    </header>

    <StudioLearning refreshKey={refreshKey} />

    {error ? <div className={styles.inlineError} role="alert">{error}</div> : null}
    {notice ? <div className={styles.inlineNotice}>{notice}</div> : null}

    <div className={styles.studioRunsToolbar}>
      <div className={styles.studioRunsFilters} role="group" aria-label="Show runs">
        {[['all', `All ${data?.runs.length ?? ''}`], ['failed', `Failed ${counts.failed || 0}`], ['needs_human', `Needed you ${counts.needs_human || 0}`], ['uploaded', `Uploaded ${counts.uploaded || 0}`]].map(([id, label]) =>
          <button type="button" key={id} className={`${styles.toolbarButton} ${filter === id ? styles.studioRunsFilterActive : ''}`} aria-pressed={filter === id} onClick={() => setFilter(id)}>{label}</button>)}
      </div>
      <div className={styles.studioRunsBulk}>
        {confirmBar('selected', `Delete ${selection.runs.length ? `${selection.runs.length} run${selection.runs.length === 1 ? '' : 's'}` : ''}${selection.runs.length && selection.files.length ? ' and ' : ''}${selection.files.length ? `${selection.files.length} file${selection.files.length === 1 ? '' : 's'}` : ''} (${size(selection.bytes)})?`, { runs: selection.runs, files: selection.files }, 'Selected')
          || <button type="button" className={styles.toolbarButton} disabled={!selection.runs.length && !selection.files.length} onClick={() => setConfirm('selected')}><Trash2 size={13} />Delete selected{selection.bytes ? ` (${size(selection.bytes)})` : ''}</button>}
        {confirmBar('older', `Delete ${olderMatch.count} run${olderMatch.count === 1 ? '' : 's'} older than ${olderThan} day${Number(olderThan) === 1 ? '' : 's'} (${size(olderMatch.bytes)})?`, { olderThanDays: Number(olderThan) }, `Older than ${olderThan} days`)
          || <span className={styles.studioRunsOlder}>
            <label>Older than <input type="number" min="0" max="365" value={olderThan} onChange={(event) => setOlderThan(Math.max(0, Math.min(365, Number(event.target.value) || 0)))} /> days</label>
            <button type="button" className={styles.toolbarButton} disabled={!olderMatch.count} onClick={() => setConfirm('older')}><Trash2 size={13} />Delete {olderMatch.count || ''}</button>
          </span>}
      </div>
    </div>

    {data && !runs.length ? <p className={styles.processEmpty}>{data.runs.length ? 'No runs match this filter.' : 'No screenshots saved yet. They appear here after the Studio screen uploader runs.'}</p> : null}

    <ol className={styles.studioRunsList}>
      {runs.map((run) => {
        const [label, tone] = OUTCOME[run.outcome] || OUTCOME.unknown;
        const runSelected = selectedRuns.has(run.name);
        return <li key={run.name} id={`studio-run-${run.name}`} className={`${styles.studioRunCard} ${focusRun === run.name ? styles.studioRunFocused : ''}`}>
          <header>
            <label className={styles.studioRunCheck}>
              <input type="checkbox" checked={runSelected} disabled={run.active} onChange={() => toggle(setSelectedRuns, run.name)} aria-label={`Select run ${run.name}`} />
              <strong>{when(run.startedAt)}</strong>
            </label>
            <span className={`${styles.statusPill} ${tone}`}>{run.active ? 'Running' : label}</span>
            <small>{run.files.length} file{run.files.length === 1 ? '' : 's'} · {size(run.bytes)} · <code>{run.name}</code></small>
            {!run.active && (confirmBar(`run:${run.name}`, 'Delete this run?', { runs: [run.name] }, `Run ${run.name}`)
              || <button type="button" className={styles.toolbarButton} onClick={() => setConfirm(`run:${run.name}`)}><Trash2 size={13} />Delete run</button>)}
          </header>
          <ul className={styles.studioRunFiles}>
            {run.files.map((file) => <li key={file.path} className={runSelected || selectedFiles.has(file.path) ? styles.studioRunFileSelected : ''}>
              {file.image
                ? <a href={`/?view=screenshots&file=${encodeURIComponent(file.path)}`} onClick={(event) => { if (!event.metaKey && !event.ctrlKey && openScreenshot(file.path)) event.preventDefault(); }} title={`Open ${file.name}`}>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={screenshotSrc(file.path)} alt={file.name} loading="lazy" />
                </a>
                : <span className={styles.studioRunFileOther}>{file.name.split('.').pop()}</span>}
              <label>
                <input type="checkbox" checked={runSelected || selectedFiles.has(file.path)} disabled={runSelected || run.active} onChange={() => toggle(setSelectedFiles, file.path)} aria-label={`Select ${file.name}`} />
                <span title={file.name}>{file.name}</span>
              </label>
              <small>{size(file.bytes)}</small>
            </li>)}
          </ul>
        </li>;
      })}
    </ol>
  </section>;
}
