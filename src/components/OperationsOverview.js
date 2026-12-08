'use client';

import { useEffect, useState } from 'react';

import { AlertTriangle, Bot, RefreshCw } from 'lucide-react';
import ChannelTag from './ui/ChannelTag';
import Section from './ui/Section';
import { errorHeadline } from '../lib/text/errorHeadline.js';
import { screenshotPaths, withoutScreenshotNote } from '../lib/text/screenshotLinks.js';
import styles from '../app/page.module.css';

const number = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });

const when = (value) => (value ? new Date(value).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');

/** One problem: channel, video, what broke, and who is on it. */
function AttentionRow({ item, onOpen }) {
  return <button type="button" className={styles.attentionRow} onClick={() => onOpen(item.videoId)} disabled={!item.videoId}>
    <ChannelTag channel={item.channel} />
    <strong>{item.title}</strong>
    <span className={styles.attentionHeadline}>{withoutScreenshotNote(item.headline)}{screenshotPaths(item.headline).length ? ' · screenshot saved' : ''}</span>
    <span className={styles.attentionAction}>{item.owner === 'you' ? item.action : item.hermes?.text}</span>
  </button>;
}

export default function OperationsOverview({ payload, loading, error, onRefresh, onNavigate, onOpenProcess }) {
  const overview = payload?.overview;
  const attention = overview?.attention || { items: [] };
  const mine = attention.items.filter((item) => item.owner === 'you');
  const hermes = attention.items.filter((item) => item.owner === 'hermes');
  // Connection checks that failed are the owner's too (job failures are listed above them already).
  const jobHeadlines = new Set(attention.items.map((item) => item.headline));
  const brokenChecks = (payload?.health || []).filter((item) => item.status === 'failed' && item.configured && !jobHeadlines.has(errorHeadline(item.detail)));
  const channels = overview?.channels || [];
  const nextUp = overview?.nextUp || [];
  const [retention, setRetention] = useState(null);
  const [retentionError, setRetentionError] = useState('');
  const [cleaning, setCleaning] = useState(false);

  const loadRetention = () => fetch('/api/control/operations/media-retention', { cache: 'no-store' })
    .then((response) => response.ok ? response.json() : Promise.reject(new Error('Cleanup failed to load.')))
    .then((data) => { setRetention(data); setRetentionError(''); })
    .catch((loadError) => setRetentionError(loadError.message));
  useEffect(() => { loadRetention(); }, []);

  async function updateRetention(enabled) {
    try {
      const response = await fetch('/api/control/operations/media-retention', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'settings', enabled, retentionDays: retention?.retentionDays || 7 }) });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Cleanup settings not saved.');
      setRetention(data);
    } catch (updateError) { setRetentionError(updateError.message); }
  }

  async function cleanReviewedMedia() {
    const candidates = retention?.preview?.candidates || [];
    if (!candidates.length || !window.confirm(`Delete ${candidates.length} local file(s)? Records and history stay.`)) return;
    setCleaning(true);
    try {
      const response = await fetch('/api/control/operations/media-retention', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'cleanup', assetIds: candidates.map((candidate) => candidate.assetId) }) });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Could not remove local media.');
      await loadRetention();
    } catch (cleanupError) { setRetentionError(cleanupError.message); } finally { setCleaning(false); }
  }

  if (loading && !overview) {
    return <div className={styles.loadingSurface}><RefreshCw size={18} className={styles.spin} /> Loading</div>;
  }

  const open = (videoId) => videoId && onOpenProcess?.(videoId);
  return (
    <div className={styles.dashboard}>
      {error && <div className={styles.inlineError}>{error}</div>}

      {(attention.items.length > 0 || brokenChecks.length > 0) && <section className={`${styles.attentionCard} ${mine.length || brokenChecks.length ? styles.attentionCardYou : ''}`} aria-label="Needs attention">
        <header>
          <AlertTriangle size={18} />
          <h2>{mine.length + brokenChecks.length ? `${mine.length + brokenChecks.length} need${mine.length + brokenChecks.length === 1 ? 's' : ''} you` : 'All handled by Hermes'}</h2>
          {hermes.length ? <span><Bot size={14} /> {hermes.length} with Hermes{attention.watcher?.pausedUntil && new Date(attention.watcher.pausedUntil) > new Date() ? ` · out of tokens until ${when(attention.watcher.pausedUntil)}` : ''}</span> : null}
        </header>
        {brokenChecks.map((item) => <button type="button" key={item.id} className={styles.attentionRow} onClick={() => onNavigate('connections')}>
          <span className={styles.channelTagNone}>Connection</span><strong>{item.label}</strong><span className={styles.attentionHeadline}>{errorHeadline(item.detail)}</span><span className={styles.attentionAction}>Fix in Connections.</span>
        </button>)}
        {mine.map((item) => <AttentionRow key={item.jobId} item={item} onOpen={open} />)}
        {hermes.length > 0 && <div className={styles.attentionHermes}>{hermes.map((item) => <AttentionRow key={item.jobId} item={item} onOpen={open} />)}</div>}
      </section>}

      {channels.length > 0 && <section className={styles.channelStrip} aria-label="Channels">
        {channels.map((entry) => <div key={`${entry.channel.kind}:${entry.channel.id}`}>
          <ChannelTag channel={entry.channel} />
          <small>{[entry.running && `${entry.running} running`, entry.queued && `${entry.queued} queued`, entry.doneToday && `${entry.doneToday} done today`].filter(Boolean).join(' · ') || 'idle'}</small>
        </div>)}
      </section>}

      <section className={styles.plainList} aria-label="Up next">
        <h2>Up next <button type="button" className={styles.iconButton} onClick={onRefresh} title="Refresh" aria-label="Refresh"><RefreshCw size={14} /></button></h2>
        {nextUp.map((video) => <button type="button" key={video.id} className={styles.plainRow} onClick={() => open(video.id)}>
          <ChannelTag channel={video.channel} />
          <strong>{video.content?.deliveryTitle || video.title}</strong>
          <span>{video.job?.currentStep ? video.job.currentStep.split(':').pop() : video.status}</span>
          <span>{video.scheduledAt ? when(video.scheduledAt) : 'now'}</span>
        </button>)}
        {!nextUp.length && <p className={styles.sectionEmpty}>Nothing queued. <button type="button" className={styles.textButton} onClick={() => onNavigate('automation')}>Create automations</button></p>}
      </section>

      <Section id="overview.cleanup" title="Media cleanup" description="Local files over 7 days old." summary={`${retention?.preview?.candidates?.length || 0} eligible`}>
        <div className={styles.retentionPanel}>
          <label><input type="checkbox" checked={Boolean(retention?.enabled)} onChange={(event) => updateRetention(event.target.checked)} /> Weekly scan</label>
          <button type="button" className={styles.toolbarButton} disabled={!retention?.preview?.candidates?.length || cleaning} onClick={cleanReviewedMedia}>{cleaning ? 'Removing…' : 'Review and remove'}</button>
          {retentionError ? <span className={styles.rowError}>{retentionError}</span> : null}
        </div>
      </Section>
    </div>
  );
}
