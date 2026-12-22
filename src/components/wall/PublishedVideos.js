'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Check, CircleAlert, CircleDashed, ExternalLink, Pencil, Send, ShieldCheck, Undo2, X } from 'lucide-react';
import { descriptionProblem, DESCRIPTION_LIMIT, normalizeText } from '../../lib/studio/editText.js';
import { shortTime } from './format.js';
import styles from './ChannelWall.module.css';

const ordinal = (n) => `${n}${['th', 'st', 'nd', 'rd'][(n % 100 > 10 && n % 100 < 14) ? 0 : n % 10] || 'th'}`;
function statusText(edit) {
  if (!edit) return '';
  if (edit.status === 'queued') return edit.queuePosition ? `On the server, ${ordinal(edit.queuePosition)} in line` : 'On the server, waiting';
  if (edit.status === 'running') return edit.note || 'The server is editing it in Studio';
  return { done: 'Saved and checked', checked: 'Checks passed, nothing saved', noop: 'Already this text', failed: 'Not changed', canceled: 'Canceled' }[edit.status] || edit.status;
}

async function call(url, options) {
  const response = await fetch(`/api/control/${url}`, { cache: 'no-store', ...options, headers: { 'Content-Type': 'application/json', ...(options?.headers || {}) } });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(payload.error || `Request failed (${response.status})`), { problems: payload.problems });
  return payload;
}

function Checks({ edit }) {
  if (!edit || ['queued', 'running'].includes(edit.status)) return null;
  return <div className={styles.editResult}>
    <p className={edit.status === 'failed' ? styles.jobError : styles.jobNote}>
      {edit.status === 'failed' ? <CircleAlert size={13} /> : edit.status === 'done' ? <ShieldCheck size={13} /> : <CircleDashed size={13} />}
      {statusText(edit)}{edit.error ? `: ${edit.error}` : ''} · {shortTime(edit.finishedAt || edit.updatedAt)}
    </p>
    {edit.checks?.length ? <ul className={styles.checks}>{edit.checks.map((check, index) => <li key={`${check.name}-${index}`} data-ok={String(check.ok)}>
      {check.ok === true ? <Check size={12} /> : check.ok === false ? <X size={12} /> : <CircleDashed size={12} />}<span>{check.detail}</span>
    </li>)}</ul> : null}
  </div>;
}

function VideoRow({ video, draft, accept, problem: sendProblem, onDraft, onAccept, onSend }) {
  const [open, setOpen] = useState(false);
  const edit = video.lastEdit;
  const active = edit && ['queued', 'running'].includes(edit.status);
  // While a change waits on the server, the box shows the text that was sent, not the old one.
  const base = active ? edit.description : video.description ?? '';
  const text = draft ?? base;
  const changed = draft !== undefined && normalizeText(draft) !== normalizeText(base);
  const problem = descriptionProblem(text);

  return <div className={styles.published} data-changed={changed || undefined}>
    <div className={styles.publishedHead}>
      <strong title={video.title}>{video.title}</strong>
      <span className={active ? styles.state_running : ''}>{changed ? 'Changed, not sent' : edit ? statusText(edit) : shortTime(video.publishedAt)}</span>
      <a href={video.url} target="_blank" rel="noreferrer" className={styles.iconLink} aria-label={`Open ${video.remoteId} on YouTube`}><ExternalLink size={13} /></a>
      <button type="button" className={styles.button} onClick={() => setOpen((value) => !value)} aria-expanded={open}><Pencil size={13} />{open ? 'Close' : 'Edit description'}</button>
    </div>
    {open ? <div className={styles.editor}>
      <label className={styles.editorLabel} htmlFor={`desc-${video.remoteId}`}>New description for {video.remoteId}</label>
      <textarea id={`desc-${video.remoteId}`} value={text} onChange={(event) => onDraft(event.target.value)} rows={8} />
      <div className={styles.editorFoot}>
        <span className={problem ? styles.jobError : styles.jobNote}>{problem || `${text.length.toLocaleString('en')} / ${DESCRIPTION_LIMIT.toLocaleString('en')}`}</span>
        {edit?.code === 'TITLE_MISMATCH' ? <label className={styles.confirm}><input type="checkbox" checked={accept} onChange={(event) => onAccept(event.target.checked)} />This is the right video; edit anyway</label> : null}
        {changed ? <button type="button" className={styles.button} onClick={() => onDraft(undefined)}><Undo2 size={13} />Undo</button> : null}
        <button type="button" className={styles.button} disabled={Boolean(problem)} onClick={() => onSend(true)} title="Run every check on the server; save nothing">Check only</button>
        <button type="button" className={styles.primary} disabled={Boolean(problem) || !changed} onClick={() => onSend(false)}>Save to YouTube</button>
      </div>
      {active ? <p className={styles.jobNote}>{statusText(edit)}. Sending again replaces the waiting text.</p> : null}
      {sendProblem ? <p className={styles.jobError} role="alert">{sendProblem}</p> : null}
      <Checks edit={edit} />
    </div> : edit?.status === 'failed' ? <Checks edit={edit} /> : null}
  </div>;
}

/**
 * Videos on YouTube for this account's channel. Change as many descriptions as
 * you like, then send them together: the server works through them in order
 * and reports back when the batch is finished.
 */
export default function PublishedVideos({ channelIds }) {
  const [videos, setVideos] = useState(null);
  const [server, setServer] = useState(null);
  const [error, setError] = useState('');
  const [drafts, setDrafts] = useState({});
  const [accepts, setAccepts] = useState({});
  const [problems, setProblems] = useState({});
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState('');
  const key = channelIds.join(',');

  const load = useCallback(async () => {
    try {
      const results = await Promise.all(key.split(',').map((channelId) => call(`operations/video-edits?channelId=${encodeURIComponent(channelId)}`)));
      setVideos(results.flatMap((result) => result.published));
      setServer(results[0]?.server || null);
      setError('');
    } catch (loadError) { setError(loadError.message); }
  }, [key]);
  const waiting = (videos || []).some((video) => ['queued', 'running'].includes(video.lastEdit?.status));
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (!waiting) return undefined;
    const timer = setInterval(() => { if (!document.hidden) load(); }, 4000);
    return () => clearInterval(timer);
  }, [waiting, load]);

  const baseOf = (video) => (['queued', 'running'].includes(video.lastEdit?.status) ? video.lastEdit.description : video.description);
  const changed = useMemo(() => (videos || []).filter((video) => drafts[video.remoteId] !== undefined
    && normalizeText(drafts[video.remoteId]) !== normalizeText(baseOf(video))), [videos, drafts]);
  const blocked = changed.some((video) => descriptionProblem(drafts[video.remoteId]));

  async function send(list, checkOnly = false) {
    setSending(true); setSent(''); setProblems({});
    try {
      const items = list.map((video) => ({ remoteId: video.remoteId, description: drafts[video.remoteId] ?? video.description ?? '', checkOnly, acceptTitle: Boolean(accepts[video.remoteId]) }));
      const { batch } = await call('operations/video-edits', { method: 'POST', body: JSON.stringify({ action: 'queue-batch', items }) });
      setDrafts((all) => Object.fromEntries(Object.entries(all).filter(([id]) => !items.some((item) => item.remoteId === id))));
      setSent(`${batch.total} ${checkOnly ? 'check' : 'change'}${batch.total === 1 ? '' : 's'} sent to the server. It works through them in order; you'll get a notice when they are done. You can keep editing.`);
      await load();
    } catch (sendError) {
      const byVideo = Object.fromEntries((sendError.problems || []).map((item) => [item.remoteId, item.message]));
      setProblems(Object.keys(byVideo).length ? byVideo : Object.fromEntries(list.map((video) => [video.remoteId, sendError.message])));
      setSent('');
      setError(Object.keys(byVideo).length > 1 ? sendError.message : '');
    } finally { setSending(false); }
  }

  if (!videos) return error ? <p className={styles.jobError} role="alert">{error}</p> : <p className={styles.empty}>Loading videos…</p>;
  const workerDown = server?.worker && !server.worker.online;
  return <div>
    {server ? <p className={workerDown || !server.worker ? styles.jobError : styles.jobNote}>
      {!server.worker ? 'No server worker has reported in, so nothing will be processed. Start the worker on the server.'
        : workerDown ? `The server's worker (${server.worker.host}) last reported ${shortTime(server.worker.heartbeatAt)}; changes wait until it is back.`
          : server.current ? `Server (${server.worker.host}): ${server.current.note || 'working'}${server.queued ? ` · ${server.queued} waiting` : ''}`
            : server.queued ? `Server (${server.worker.host}): ${server.queued} waiting` : `Server (${server.worker.host}) is idle.`}
    </p> : null}
    {error ? <p className={styles.jobError} role="alert">{error}</p> : null}
    {sent ? <p className={styles.jobNote} role="status">{sent}</p> : null}
    {videos.length ? videos.map((video) => <VideoRow key={video.remoteId} video={video} draft={drafts[video.remoteId]} accept={Boolean(accepts[video.remoteId])}
      problem={problems[video.remoteId]}
      onDraft={(value) => setDrafts((all) => { const next = { ...all }; if (value === undefined) delete next[video.remoteId]; else next[video.remoteId] = value; return next; })}
      onAccept={(value) => setAccepts((all) => ({ ...all, [video.remoteId]: value }))}
      onSend={(checkOnly) => send([video], checkOnly)} />)
      : <p className={styles.empty}>No uploads from this app are recorded for this channel.</p>}
    {changed.length > 1 ? <div className={styles.sendBar} role="region" aria-label="Changes not sent yet">
      <span>{changed.length} descriptions changed, not sent</span>
      <button type="button" className={styles.button} onClick={() => setDrafts({})} disabled={sending}><Undo2 size={13} />Discard all</button>
      <button type="button" className={styles.primary} onClick={() => send(changed)} disabled={sending || blocked}><Send size={13} />{sending ? 'Sending…' : `Send all ${changed.length} to the server`}</button>
    </div> : null}
  </div>;
}
