'use client';

import { useState } from 'react';
import { ChevronRight, RotateCcw, SquareArrowOutUpRight } from 'lucide-react';
import ProgressTree from '../ProgressTree';
import ErrorText from '../ui/ErrorText';
import { currentStep } from '../../lib/operations/channelWall.js';
import { shortTime, stepName } from './format.js';
import styles from './ChannelWall.module.css';

/** One process. Closed: title and where it is. Open: every step with its log. */
export default function JobRow({ job, onOpen, onRetry }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const step = currentStep(job);
  const where = job.status === 'running' ? `${stepName(step?.step)} · ${Math.round(Number(step?.progress) || 0)}%`
    : job.status === 'queued' ? (job.scheduledFor ? shortTime(job.scheduledFor) : 'Next free slot')
      : job.status === 'review' ? 'Waiting for review' : `${job.status} · ${shortTime(job.updatedAt)}`;

  async function retry() {
    setBusy(true); setError('');
    try { await onRetry(job.id); } catch (retryError) { setError(retryError.message); } finally { setBusy(false); }
  }

  return <details className={styles.job} open={open} onToggle={(event) => { if (event.target === event.currentTarget) setOpen(event.currentTarget.open); }}>
    <summary>
      <ChevronRight size={13} aria-hidden="true" />
      <strong title={job.title}>{job.title}</strong>
      <span>{where}</span>
    </summary>
    {open ? <div className={styles.jobBody}>
      {job.headline ? <ErrorText as="p" className={styles.jobError} text={job.headline} /> : null}
      {job.nextAction ? <p className={styles.jobNote}>{job.nextAction}</p> : null}
      <ProgressTree job={job} />
      <dl className={styles.facts}>
        <div><dt>Job</dt><dd>#{job.id}</dd></div>
        <div><dt>Worker</dt><dd>{job.workerId || 'Not claimed'}</dd></div>
        <div><dt>Last progress</dt><dd>{shortTime(job.heartbeatAt) || 'None yet'}</dd></div>
        <div><dt>Source</dt><dd title={job.sourceInput}>{job.sourceId}: {job.sourceInput}</dd></div>
      </dl>
      {error ? <p className={styles.jobError} role="alert">{error}</p> : null}
      <div className={styles.actions}>
        {job.status === 'failed' ? <button type="button" className={styles.button} onClick={retry} disabled={busy}><RotateCcw size={13} />{busy ? 'Retrying…' : 'Retry'}</button> : null}
        {job.videoRecordId ? <button type="button" className={styles.button} onClick={() => onOpen(job.videoRecordId)}><SquareArrowOutUpRight size={13} />Open full process</button> : null}
      </div>
    </div> : null}
  </details>;
}
