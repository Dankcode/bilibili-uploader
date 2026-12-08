'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import LibraryUpload from './LibraryUpload';
import {
  ChevronLeft, ChevronRight, Edit3, ExternalLink,
  RefreshCw, RotateCcw, Search, StopCircle, Trash2, X,
} from 'lucide-react';
import { ScreenshotLink } from './ui/ErrorText';
import { screenshotHeadline, screenshotPaths } from '../lib/text/screenshotLinks.js';
import ChannelTag from './ui/ChannelTag';
import styles from '../app/page.module.css';

const number = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });

function tone(status) {
  if (['published', 'completed', 'done'].includes(status)) return styles.statusOk;
  if (['failed', 'canceled'].includes(status)) return styles.statusDanger;
  if (['queued', 'processing', 'running', 'scheduled'].includes(status)) return styles.statusRunning;
  if (status === 'review') return styles.statusWarn;
  return styles.statusMuted;
}

function deliveryLabel(video) {
  if (video.publication?.status === 'submitted' || video.status === 'submitted') return 'Submitted to YouTube';
  if (video.publication?.platformId === 'youtube' || video.status === 'published') return 'Uploaded to YouTube';
  if (['completed', 'done'].includes(video.job?.status || video.status)) return 'Completed · not uploaded';
  if (['queued', 'processing', 'running', 'scheduled', 'review'].includes(video.job?.status || video.status)) return 'Not uploaded · in automation';
  return 'Not uploaded';
}

export default function VideoLibrary({ refreshKey = 0 }) {
  const [query, setQuery] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [status, setStatus] = useState('');
  const [channel, setChannel] = useState('');
  const [channelOptions, setChannelOptions] = useState([]);
  const [offset, setOffset] = useState(0);
  const [data, setData] = useState({ videos: [], total: 0, limit: 50, offset: 0 });
  const [selected, setSelected] = useState(new Set());
  const [editing, setEditing] = useState(null);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [uploadOpen, setUploadOpen] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const params = new URLSearchParams({ query, status, channel, limit: '50', offset: String(offset) });
      const response = await fetch(`/api/control/operations/videos?${params}`, { cache: 'no-store' });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || 'Could not load video catalog');
      setData(payload);
      setSelected(new Set());
    } catch (loadError) {
      setError(loadError.message);
    } finally {
      setLoading(false);
    }
  }, [offset, query, status, channel]);
  useEffect(() => {
    fetch('/api/control/operations/youtube-authorizations', { cache: 'no-store' })
      .then((response) => (response.ok ? response.json() : { authorizations: [] }))
      .then((payload) => setChannelOptions((payload.authorizations || []).map((item) => ({ id: item.channelId, title: item.channelTitle || item.emailAddress }))))
      .catch(() => setChannelOptions([]));
  }, []);

  useEffect(() => {
    const timer = setTimeout(load, 180);
    return () => clearTimeout(timer);
  }, [load, refreshKey]);

  const selectedJobs = useMemo(() => data.videos.filter((video) => selected.has(video.id) && video.job?.id).map((video) => video.job.id), [data.videos, selected]);
  const allSelected = data.videos.length > 0 && data.videos.every((video) => selected.has(video.id));

  const toggleAll = () => setSelected(allSelected ? new Set() : new Set(data.videos.map((video) => video.id)));
  const toggleOne = (id) => setSelected((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  async function bulkAction(action) {
    if (!selectedJobs.length) return;
    setNotice('');
    setError('');
    try {
      const response = await fetch('/api/control/pipeline/jobs', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, jobIds: selectedJobs }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || 'Bulk operation failed');
      const failed = payload.results.filter((result) => !result.ok).length;
      const firstFailure = payload.results.find((result) => !result.ok);
      setNotice(`${payload.results.length - failed} jobs updated${failed ? `, ${failed} skipped` : ''}.`);
      // Say why: a skipped retry is usually an unsettled upload or a used-up cap,
      // both of which the video's own page can resolve.
      if (firstFailure) setError(`Job ${firstFailure.jobId}: ${firstFailure.error}${failed > 1 ? ` (and ${failed - 1} more)` : ''}. Open the video to fix it.`);
      await load();
    } catch (actionError) {
      setError(actionError.message);
    }
  }

  async function deleteRecord(video) {
    if (!window.confirm(`Delete “${video.title}”? History is kept. Cancel active jobs first.`)) return;
    setNotice(''); setError('');
    try {
      const response = await fetch('/api/control/operations/videos', {
        method: 'DELETE', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ videoId: video.id, ifMatch: video.updatedAt }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || 'Could not delete video record');
      setNotice('Deleted.');
      if (data.videos.length === 1 && offset > 0) setOffset(Math.max(0, offset - data.limit));
      else await load();
    } catch (deleteError) { setError(deleteError.message); }
  }

  async function saveEdit(event) {
    event.preventDefault();
    try {
      const response = await fetch('/api/control/operations/videos', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          videoId: editing.id,
          patch: {
            title: editing.deliveryTitle || editing.title,
            campaign: editing.campaign,
            priority: editing.priority,
            status: editing.status,
            scheduledAt: editing.scheduledAt ? new Date(editing.scheduledAt).toISOString() : '',
            sourceUrl: editing.sourceUrl,
            metadata: {
              sourceTitle: editing.sourceTitle,
              sourceDescription: editing.sourceDescription,
              sourceUrl: editing.sourceUrl,
              sourceValid: editing.sourceValid,
              deliveryTitle: editing.deliveryTitle,
              deliveryDescription: editing.deliveryDescription,
              uploadMetadata: { titleEn: editing.deliveryTitle || editing.title, descriptionEn: editing.deliveryDescription, tags: String(editing.deliveryTags || '').split(',').map((tag) => tag.trim()).filter(Boolean) },
            },
          },
        }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || 'Could not update video');
      setEditing(null);
      setNotice('Video record updated.');
      await load();
    } catch (saveError) {
      setError(saveError.message);
    }
  }

  return (
    <section className={styles.libraryView}>
      <div className={styles.viewToolbar}>
        <button type="button" className={styles.toolbarButton} onClick={() => setSearchOpen((open) => !open)} aria-expanded={searchOpen}><Search size={14} /> {searchOpen ? 'Hide search' : 'Search'}</button>
        {searchOpen && <label className={styles.searchField}>
          <Search size={15} />
          <input value={query} onChange={(event) => { setQuery(event.target.value); setOffset(0); }} placeholder="Search title, campaign, or source" autoFocus />
          {query && <button type="button" onClick={() => setQuery('')} title="Clear search" aria-label="Clear search"><X size={14} /></button>}
        </label>}
        <select className={styles.compactSelect} value={channel} onChange={(event) => { setChannel(event.target.value); setOffset(0); }} aria-label="Filter by channel">
          <option value="">All channels</option>
          {channelOptions.map((option) => <option key={option.id} value={option.id}>{option.title}</option>)}
          <option value="studio">Studio browser</option>
        </select>
        <select className={styles.compactSelect} value={status} onChange={(event) => { setStatus(event.target.value); setOffset(0); }} aria-label="Filter by status">
          <option value="">All stages</option>
          {['draft', 'queued', 'processing', 'review', 'scheduled', 'submitted', 'published', 'completed', 'failed', 'canceled'].map((value) => <option key={value} value={value}>{value}</option>)}
        </select>
        <button type="button" className={styles.iconButton} onClick={load} title="Refresh library" aria-label="Refresh library"><RefreshCw size={16} /></button>
        <div className={styles.toolbarDivider} />
        <span className={styles.selectionCount}>{selected.size} selected</span>
        <button type="button" className={styles.toolbarButton} disabled={!selected.size} onClick={() => setUploadOpen(true)}>Upload selected</button>
        <button type="button" className={styles.toolbarButton} disabled={!selectedJobs.length} onClick={() => bulkAction('bulkRetry')}><RotateCcw size={14} /> Retry</button>
        <button type="button" className={styles.toolbarButton} disabled={!selectedJobs.length} onClick={() => bulkAction('bulkCancel')}><StopCircle size={14} /> Cancel</button>
      </div>

      {(notice || error) && <div className={error ? styles.inlineError : styles.inlineNotice}>{error || notice}</div>}

      <div className={styles.opsPanel}>
        <div className={styles.catalogHeader}>
          <div><h2>{number.format(data.total)} videos</h2></div>
          <span>{loading ? 'Updating' : `${data.offset + 1}-${Math.min(data.offset + data.limit, data.total || 0)}`}</span>
        </div>
        <div className={styles.opsTableWrap}>
          <table className={`${styles.opsTable} ${styles.libraryTable}`}>
            <thead><tr>
              <th className={styles.checkboxCell}><input type="checkbox" checked={allSelected} onChange={toggleAll} aria-label="Select all visible videos" /></th>
              <th>Channel</th><th>Video</th><th>Status</th><th>Schedule</th><th>Views</th><th aria-label="Actions" />
            </tr></thead>
            <tbody>
              {data.videos.map((video) => (
                <tr key={video.id} className={styles.libraryRow} onClick={() => window.location.assign(`/videos/${video.id}`)}>
                  <td className={styles.checkboxCell} onClick={(event) => event.stopPropagation()}><input type="checkbox" checked={selected.has(video.id)} onChange={() => toggleOne(video.id)} aria-label={`Select ${video.title}`} /></td>
                  <td><ChannelTag channel={video.channel} /></td>
                  <td><strong>{video.content?.deliveryTitle || video.title}</strong>{video.content?.sourceTitle && video.content.sourceTitle !== (video.content?.deliveryTitle || video.title) ? <small>{video.content.sourceTitle}</small> : null}</td>
                  <td><span className={`${styles.statusPill} ${tone(video.job?.status || video.status)}`}>{video.job?.status || video.status}</span>{!video.job?.error && <small>{deliveryLabel(video)}</small>}{video.job?.error && <small className={styles.rowError} title={video.job.error}>{screenshotHeadline(video.job.error)}</small>}{screenshotPaths(video.job?.error).map((shot) => <ScreenshotLink key={shot} path={shot} />)}</td>
                  <td>{video.scheduledAt ? new Date(video.scheduledAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : 'Immediate'}</td>
                  <td>{number.format(video.metrics?.views || 0)}</td>
                  <td className={styles.rowActionsCell}><div className={styles.rowActions}>
                    {video.content?.sourceUrl ? <a className={styles.iconButton} href={video.content.sourceUrl} target="_blank" rel="noreferrer" title="Open Bilibili source" aria-label="Open Bilibili source" onClick={(event) => event.stopPropagation()}><ExternalLink size={15} /></a> : null}
                    {video.content?.deliveryUrl ? <a className={styles.iconButton} href={video.content.deliveryUrl} target="_blank" rel="noreferrer" title="Open YouTube delivery" aria-label="Open YouTube delivery" onClick={(event) => event.stopPropagation()}><ExternalLink size={15} /></a> : null}
                    <button type="button" className={styles.iconButton} onClick={(event) => { event.stopPropagation(); setEditing({ ...video, scheduledAt: video.scheduledAt ? video.scheduledAt.slice(0, 16) : '', sourceTitle: video.content?.sourceTitle || video.title, sourceDescription: video.content?.sourceDescription || '', sourceUrl: video.content?.sourceUrl || video.sourceUrl || '', sourceValid: video.content?.sourceValid || '', deliveryTitle: video.content?.deliveryTitle || video.title, deliveryDescription: video.content?.deliveryDescription || '', deliveryTags: (video.metadata?.uploadMetadata?.tags || video.metadata?.tags || []).join(', ') }); }} title="Edit video record" aria-label={`Edit ${video.title}`}><Edit3 size={15} /></button>
                    <button type="button" className={styles.iconButton} onClick={(event) => { event.stopPropagation(); deleteRecord(video); }} title="Delete video record" aria-label={`Delete ${video.title}`}><Trash2 size={15} /></button>
                  </div></td>
                </tr>
              ))}
              {!data.videos.length && <tr><td colSpan="7"><div className={styles.emptyTable}>{loading ? 'Loading catalog...' : 'No videos match this view.'}</div></td></tr>}
            </tbody>
          </table>
        </div>
        <div className={styles.paginationBar}>
          <button type="button" className={styles.iconButton} disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - data.limit))} title="Previous page" aria-label="Previous page"><ChevronLeft size={16} /></button>
          <span>Page {Math.floor(offset / data.limit) + 1} of {Math.max(1, Math.ceil(data.total / data.limit))}</span>
          <button type="button" className={styles.iconButton} disabled={offset + data.limit >= data.total} onClick={() => setOffset(offset + data.limit)} title="Next page" aria-label="Next page"><ChevronRight size={16} /></button>
        </div>
      </div>

      {editing && <div className={styles.modalOverlay} onMouseDown={(event) => event.target === event.currentTarget && setEditing(null)}>
        <form className={styles.recordModal} onSubmit={saveEdit}>
          <div className={styles.modalTitleRow}><div><span className={styles.eyebrow}>Video record</span><h2>Edit catalog details</h2></div><button type="button" className={styles.iconButton} onClick={() => setEditing(null)} title="Close" aria-label="Close"><X size={17} /></button></div>
          <div className={styles.formGridTwo}>
            <label className={styles.formField}><span>Original / source title</span><input value={editing.sourceTitle || ''} onChange={(event) => setEditing({ ...editing, sourceTitle: event.target.value })} /></label>
            <label className={styles.formField}><span>English delivery title</span><input value={editing.deliveryTitle || editing.title} onChange={(event) => setEditing({ ...editing, deliveryTitle: event.target.value })} required /></label>
          </div>
          <label className={styles.formField}><span>Bilibili source URL</span><input type="url" value={editing.sourceUrl || ''} onChange={(event) => setEditing({ ...editing, sourceUrl: event.target.value })} placeholder="https://www.bilibili.com/video/..." /></label>
          <div className={styles.formGridTwo}>
            <label className={styles.formField}><span>Original / source description</span><textarea rows="3" value={editing.sourceDescription || ''} onChange={(event) => setEditing({ ...editing, sourceDescription: event.target.value })} /></label>
            <label className={styles.formField}><span>English delivery description</span><textarea rows="3" value={editing.deliveryDescription || ''} onChange={(event) => setEditing({ ...editing, deliveryDescription: event.target.value })} /></label>
          </div>
          <label className={styles.formField}><span>Upload tags (comma separated)</span><input value={editing.deliveryTags || ''} maxLength={500} onChange={(event) => setEditing({ ...editing, deliveryTags: event.target.value })} /></label>
          <label className={styles.formField}><span>Source ready for delivery</span><select value={editing.sourceValid || ''} onChange={(event) => setEditing({ ...editing, sourceValid: event.target.value })}><option value="">Not recorded</option><option value="Valid">Valid</option><option value="Needs review">Needs review</option></select></label>
          <label className={styles.formField}><span>Campaign</span><input value={editing.campaign || ''} onChange={(event) => setEditing({ ...editing, campaign: event.target.value })} /></label>
          <div className={styles.formGridTwo}>
            <label className={styles.formField}><span>Stage</span><select value={editing.status} onChange={(event) => setEditing({ ...editing, status: event.target.value })}>{['draft', 'queued', 'processing', 'review', 'scheduled', 'submitted', 'published', 'completed', 'failed', 'canceled'].map((value) => <option key={value}>{value}</option>)}</select></label>
            <label className={styles.formField}><span>Priority</span><input type="number" min="-100" max="100" value={editing.priority} onChange={(event) => setEditing({ ...editing, priority: event.target.value })} /></label>
          </div>
          <label className={styles.formField}><span>Scheduled start</span><input type="datetime-local" value={editing.scheduledAt || ''} onChange={(event) => setEditing({ ...editing, scheduledAt: event.target.value })} /></label>
          <div className={styles.modalActions}><button type="button" className={styles.buttonSecondary} onClick={() => setEditing(null)}>Cancel</button><button type="submit" className={styles.buttonPrimary}>Save record</button></div>
        </form>
      </div>}
      {uploadOpen && <LibraryUpload videoIds={[...selected]} onClose={() => setUploadOpen(false)} onQueued={(batch) => { setUploadOpen(false); setNotice(`${batch.jobs.length} uploads queued.`); load(); }} />}
    </section>
  );
}
