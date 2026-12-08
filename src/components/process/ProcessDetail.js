'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import ProcessCanvas from './ProcessCanvas';
import ProcessHeader from './ProcessHeader';
import MediaHistory from './MediaHistory';
import NodeInspector from './NodeInspector';
import ProcessEditor from './ProcessEditor';
import { MetadataReview } from '../PipelineDashboard';
import styles from '../../app/page.module.css';

export default function ProcessDetail({ videoId, embedded = false, onClose = null, onChanged = null }) {
  const router = useRouter();
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  // Kept apart from the load error: polling clears that one every few seconds,
  // which used to wipe a failed Retry's message before anyone could read it.
  const [actionError, setActionError] = useState('');
  const [live, setLive] = useState(true);
  const [selectedId, setSelectedId] = useState('');
  const [updatedAt, setUpdatedAt] = useState(null);
  const [editing, setEditing] = useState(false);
  const [mailEvents, setMailEvents] = useState([]);
  const load = useCallback(async () => {
    try {
      const response = await fetch(`/api/control/operations/videos/${videoId}/process`, { cache: 'no-store' });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || 'Could not load this video process.');
      setData(payload); setError(''); setUpdatedAt(new Date());
      setSelectedId((current) => current || new URLSearchParams(window.location.hash.replace(/^#/, '')).get('node') || payload.graph?.nodes?.find((node) => ['failed', 'running', 'review'].includes(node.status))?.id || payload.graph?.nodes?.[0]?.id || '');
    } catch (loadError) { setError(loadError.message); }
  }, [videoId]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    fetch(`/api/control/mail/threads/${videoId}`, { cache: 'no-store' })
      .then((response) => response.ok ? response.json() : { events: [] })
      .then((payload) => setMailEvents(payload.events || []))
      .catch(() => setMailEvents([]));
  }, [videoId]);
  const interval = useMemo(() => data?.graph?.nodes?.some((node) => node.status === 'running') ? 3_000 : 15_000, [data]);
  useEffect(() => {
    if (!live) return undefined;
    const tick = () => { if (!document.hidden) load(); };
    const timer = setInterval(tick, interval);
    document.addEventListener('visibilitychange', tick);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', tick); };
  }, [interval, live, load]);
  useEffect(() => {
    const onEscape = (event) => { if (event.key === 'Escape') { if (selectedId) setSelectedId(''); else if (embedded) onClose?.(); else router.back(); } };
    window.addEventListener('keydown', onEscape); return () => window.removeEventListener('keydown', onEscape);
  }, [router, selectedId, embedded, onClose]);
  function select(id) { setSelectedId(id); window.history.replaceState(null, '', `#node=${encodeURIComponent(id)}`); }
  async function approveMetadata(jobId, metadata, version) {
    const response = await fetch('/api/control/pipeline/jobs', { method: 'POST', headers: { 'Content-Type': 'application/json', 'If-Match': version }, body: JSON.stringify({ action: 'approveMetadata', jobId, metadata }) });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || 'Could not approve metadata');
    await load();
  }
  async function action(action, extra = {}) {
    setActionError('');
    try {
      const response = await fetch('/api/control/pipeline/jobs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...extra, action, jobId: data.job.id }) });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) { setActionError(payload.error || `Could not ${action} job (HTTP ${response.status}).`); await load(); return false; }
    } catch (requestError) {
      setActionError(`Could not reach the app to ${action} this job: ${requestError.message}`);
      return false;
    }
    await load();
    return true;
  }
  // Run the process again from one step (the step inspector's button).
  async function rerunFrom(stepId, extra = {}) {
    const ok = await action('rerunFrom', { ...extra, stepId });
    if (ok) setLive(true);
    return ok;
  }
  function back() { if (embedded) return onClose?.(); if (window.history.length > 1 && document.referrer.startsWith(window.location.origin)) router.back(); else router.push('/?view=library'); }
  if (error && !data) return <div className={styles.processError}><p>{error}</p><button className={styles.buttonPrimary} type="button" onClick={load}>Retry</button></div>;
  if (!data) return <div className={styles.processLoading}><span /><span /><span /><span /></div>;
  const selected = data.graph?.nodes?.find((node) => node.id === selectedId) || null;
  return <section className={styles.processDetail}><ProcessHeader data={data} live={live} onLive={setLive} onAction={action} onBack={back} onEdit={() => setEditing(true)} />{actionError ? <div className={styles.inlineError} role="alert">{actionError} <button className={styles.toolbarButton} type="button" onClick={() => setActionError('')}>Dismiss</button></div> : null}{data.capabilities.canApproveMetadata && <MetadataReview key={data.job.id} job={data.job} onApprove={approveMetadata} />}<div className={styles.processContent}><div className={styles.processCanvasPanel}>{data.planned ? <p className={styles.processEmpty}>Not run yet. Planned steps:</p> : null}<ProcessCanvas graph={data.graph} selectedId={selectedId} onSelect={select} /><MediaHistory versions={data.versions} currentVersionId={data.video.currentVersionId} /><small className={styles.processUpdated}>{live ? 'Live updates enabled' : 'Updates paused'} · {updatedAt ? `updated ${updatedAt.toLocaleTimeString()}` : ''}</small>{mailEvents.length > 0 && <div className={styles.preflightList}><strong>Mail timeline</strong>{mailEvents.map((event) => <div className={styles.checkItem} key={event.id}><div className={styles.jobTopLine}><strong>{event.subject || event.eventKind}</strong><span>{event.severity || event.direction}</span></div><div className={styles.jobSource}>{event.detail || event.snippet}</div><small>{event.receivedAt || event.sentAt}</small></div>)}</div>}</div>{selected ? <NodeInspector node={selected} nodes={data.graph?.nodes || []} canRerun={data.capabilities.canRerun} onRerun={rerunFrom} videoId={videoId} jobId={data.job?.id} canApproveCorrections={data.capabilities.canApproveCorrections} onClose={() => setSelectedId('')} onRefresh={load} /> : null}</div>{editing ? <ProcessEditor job={data.job} onClose={() => setEditing(false)} onSaved={() => { setEditing(false); load(); onChanged?.(); }} /> : null}{error ? <div className={styles.inlineError}>{error}</div> : null}</section>;
}
