'use client';

/**
 * PUBLISH — minimal release-layer view (phase 0).
 *
 * An invisible governor is worse than no governor: a job that silently waits
 * until midnight Pacific looks exactly like a stuck worker. This view shows the
 * three things the release layer decides — how much budget is left, what is
 * being held and until when, and which upload attempts are unconfirmed.
 *
 * Chips encode state in SHAPE as well as colour: filled = confirmed,
 * outlined = queued, dashed = held for budget, solid red = failed.
 */
import { useCallback, useEffect, useState } from 'react';
import { errorHeadline } from './process/stepInfo';
import styles from '../app/page.module.css';
import YouTubePosts from './YouTubePosts';
import Section from './ui/Section';
import ChannelTag from './ui/ChannelTag';
import { ArrowRight } from 'lucide-react';

function formatWhen(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function relative(value) {
  const ms = new Date(value).getTime() - Date.now();
  if (!Number.isFinite(ms)) return '';
  const minutes = Math.round(Math.abs(ms) / 60000);
  const text = minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
  return ms >= 0 ? `in ${text}` : `${text} ago`;
}

const RECEIPT_CHIP = {
  confirmed: [styles.releaseChipFilled, 'Accepted'],
  sent: [styles.releaseChipAttention, 'Unconfirmed'],
  claimed: [styles.releaseChipAttention, 'Claimed'],
  failed: [styles.releaseChipFailed, 'Refused'],
  abandoned: [styles.releaseChipOutlined, 'Never arrived'],
};

function BudgetMeter({ budget }) {
  const ratio = budget.dailyUnits ? Math.min(1, budget.usedUnits / budget.dailyUnits) : 0;
  return <article className={styles.releaseBudget} aria-label={`${budget.label} budget for ${budget.accountRef}`}>
    <header><strong>{budget.channels?.length ? budget.channels.join(', ') : budget.accountRef}</strong><span>{budget.label}</span></header>
    <div className={styles.releaseMeter} role="meter" aria-valuemin={0} aria-valuemax={budget.dailyUnits} aria-valuenow={budget.usedUnits}>
      <i style={{ width: `${Math.round(ratio * 100)}%` }} className={ratio >= 1 ? styles.releaseMeterFull : ''} />
    </div>
    <p>
      <b>{budget.uploadsRemaining ?? '—'}</b> upload{budget.uploadsRemaining === 1 ? '' : 's'} left today
      · {budget.usedUnits.toLocaleString()} / {budget.dailyUnits.toLocaleString()} units
    </p>
    <small>Resets {budget.resetLabel} ({relative(budget.resetAt)})</small>
  </article>;
}

function StudioCard({ status }) {
  return <div className={styles.releaseStudio}>
    <p>
      {status.ok
        ? `${status.ready.length} screens captured${status.channelCheck ? ', channel check on.' : '. Add channel_badge to block wrong-channel uploads.'}`
        : `Capture ${status.missingRequired.length} more screen${status.missingRequired.length === 1 ? '' : 's'} on the upload machine first.`}
    </p>
    {!status.ok && status.missingRequired.length > 0 && <small>Missing: {status.missingRequired.join(', ')}</small>}
    <small>Capture: <code>{status.calibrateCommand}</code></small>
  </div>;
}

export default function PublishCenter() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const response = await fetch('/api/control/pipeline/release', { cache: 'no-store' });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || 'Publish data failed to load');
      setData(payload);
      setError('');
    } catch (failure) {
      setError(failure.message);
    }
  }, []);

  useEffect(() => {
    load();
    const interval = setInterval(load, 10000);
    return () => clearInterval(interval);
  }, [load]);

  const held = (data?.queue || []).filter((item) => item.held);
  const waiting = (data?.queue || []).filter((item) => !item.held);

  const open = (data?.receipts || []).filter((receipt) => ['sent', 'claimed'].includes(receipt.state));
  const settled = (data?.receipts || []).filter((receipt) => !['sent', 'claimed'].includes(receipt.state));
  const budgetSummary = data?.budgets?.length
    ? data.budgets.map((budget) => `${budget.channels?.length ? budget.channels.join(', ') : budget.accountRef}: ${budget.uploadsRemaining ?? '—'}`).join(' · ')
    : 'No API quota in use';
  const receiptRow = (receipt) => {
    const [chipClass, chipLabel] = RECEIPT_CHIP[receipt.state] || [styles.releaseChipOutlined, receipt.state];
    return <li key={receipt.id}>
      <span className={chipClass}>{chipLabel}</span>
      <div>
        <ChannelTag channel={receipt.channel} compact />
        <strong>{receipt.title || receipt.videoTitle || `Job ${receipt.jobId}`}</strong>
        <small>
          #{receipt.id} · job {receipt.jobId} · {receipt.sentAt ? `sent ${formatWhen(receipt.sentAt)}` : `created ${formatWhen(receipt.createdAt)}`}
          {receipt.resolvedBy ? ` · settled by ${receipt.resolvedBy}` : ''}
        </small>
        {receipt.url && <small><a href={receipt.url} target="_blank" rel="noreferrer">{receipt.url}</a></small>}
        {receipt.lastError && <small className={styles.releaseError} title={receipt.lastError}>{errorHeadline(receipt.lastError)}</small>}
        {['sent', 'claimed'].includes(receipt.state) && (receipt.videoId
          ? <a className={styles.receiptAnswerLink} href={`/videos/${receipt.videoId}`}>Open video <ArrowRight size={13} /></a>
          : <small>Retry job {receipt.jobId} to answer.</small>)}
      </div>
    </li>;
  };

  // Ordered by urgency: what needs a decision first, reference material last.
  return <section className={styles.releaseView} aria-label="Publish">
    {error && <p role="alert" className={styles.releaseError}>{error}</p>}
    {!data && !error && <p>Loading…</p>}

    {data && <>
      {open.length > 0 && <Section id="publish.unconfirmed" attention title="Needs your answer"
        description="Unconfirmed by YouTube. Press Retry on the video to answer."
        summary={`${open.length} need you`} tone="warn">
        <ul className={styles.releaseList}>{open.map(receiptRow)}</ul>
      </Section>}

      <Section id="publish.queue" defaultOpen title="Release queue"
        description="Ready or held uploads."
        summary={data.queue.length ? `${held.length} held · ${waiting.length} waiting` : 'Empty'} tone={held.length ? 'warn' : ''}>
        {!data.queue.length && <p className={styles.sectionEmpty}>Nothing waiting.</p>}
        <ul className={styles.releaseList}>
          {[...held, ...waiting].map((item) => <li key={item.stepId}>
            <span className={item.held ? styles.releaseChipHeld : styles.releaseChipOutlined}>{item.held ? 'Held' : item.status === 'review' ? 'In review' : 'Queued'}</span>
            <div>
              <ChannelTag channel={item.channel} compact />
              <strong>{item.title || `Job ${item.jobId}`}</strong>
              <small>Job {item.jobId} · {item.destinationId} · attempt {item.attempt}</small>
              {item.held && <small>{item.deferReason} Next eligible {formatWhen(item.nextEligibleAt)} ({relative(item.nextEligibleAt)}).</small>}
            </div>
          </li>)}
        </ul>
      </Section>

      <Section id="publish.budget" title="Upload budget"
        description="API quota left today."
        summary={budgetSummary} tone={data.budgets.some((budget) => budget.uploadsRemaining === 0) ? 'danger' : 'ok'}>
        <div className={styles.releaseBudgets}>
          {data.budgets.length
            ? data.budgets.map((budget) => <BudgetMeter key={`${budget.destinationId}:${budget.accountRef}`} budget={budget} />)
            : <p className={styles.sectionEmpty}>No budgets.</p>}
        </div>
      </Section>

      {data.studio && <Section id="publish.studio" title="Studio screen uploader"
        description="Screen-driven uploads."
        summary={data.studio.ok ? 'Calibrated' : `${data.studio.missingRequired.length} screens missing`} tone={data.studio.ok ? 'ok' : 'warn'}>
        <StudioCard status={data.studio} />
      </Section>}

      <Section id="publish.history" title="Upload history"
        description="Past upload attempts."
        summary={`${settled.length} recorded`}>
        {!settled.length && <p className={styles.sectionEmpty}>None yet.</p>}
        <ul className={styles.releaseList}>{settled.map(receiptRow)}</ul>
      </Section>

      <Section id="publish.posts" title="Community posts"
        description="Draft and approve posts."
        actions={<button type="button" className={styles.buttonSecondary} onClick={load}>Refresh</button>}>
        <YouTubePosts embedded />
      </Section>
    </>}
  </section>;
}
