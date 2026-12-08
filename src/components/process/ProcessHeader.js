'use client';

import { useState } from 'react';
import Link from 'next/link';
import { ArrowLeft, ChevronLeft, ChevronRight, Copy, Edit3, RotateCcw, StopCircle } from 'lucide-react';
import ReceiptDialog from './ReceiptDialog';
import ChannelTag from '../ui/ChannelTag';
import styles from '../../app/page.module.css';

/**
 * Retry that tells the truth: a plain retry when one can work, an explicit
 * "once more" past the attempt cap, and — when an earlier upload was never
 * confirmed — a window that asks whether it arrived before anything runs.
 */
function RetryButton({ blocker, onAction }) {
  const [asking, setAsking] = useState(false);
  if (blocker?.code === 'RECEIPT_UNSETTLED') {
    const atCap = blocker.attempts >= blocker.cap;
    return <>
      <button className={styles.toolbarButton} type="button" title="Needs your answer first" onClick={() => setAsking(true)}><span className={styles.retryAttentionDot} aria-hidden="true" /><RotateCcw size={13} />Retry</button>
      {asking ? <ReceiptDialog receipt={blocker.receipt} atCap={atCap} onClose={() => setAsking(false)}
        onAnswer={async (resolution, url) => { const ok = await onAction('retry', { settleReceipt: { id: blocker.receipt.id, resolution, url }, overrideLimit: atCap }); if (ok !== false) setAsking(false); }} /> : null}
    </>;
  }
  if (blocker?.code === 'RETRY_LIMIT') {
    return <button className={styles.toolbarButton} type="button" title={`${blocker.message} This allows attempt ${blocker.attempts + 1}.`} onClick={() => onAction('retry', { overrideLimit: true })}><RotateCcw size={13} />Retry ({blocker.attempts}/{blocker.cap} used)</button>;
  }
  return <button className={styles.toolbarButton} type="button" onClick={() => onAction('retry')}><RotateCcw size={13} />Retry</button>;
}

export default function ProcessHeader({ data, live, onLive, onAction, onBack, onEdit }) {
  const { video, job, batchSiblings, capabilities } = data;
  const copy = (value) => navigator.clipboard?.writeText(String(value || '')).catch(() => {});
  return <header className={styles.processHeader}>
    <div className={styles.processHeaderMain}><button type="button" className={styles.processBack} onClick={onBack}><ArrowLeft size={15} />Library</button><h1>{video.title}</h1><div className={styles.processChannel}><ChannelTag channel={data.channel} /></div><div className={styles.processMeta}><button type="button" onClick={() => copy(video.id)}>video {video.id}<Copy size={11} /></button>{job ? <button type="button" onClick={() => copy(job.id)}>job {job.id}<Copy size={11} /></button> : null}<span>{job?.status || 'planned'}</span></div></div>
    <div className={styles.processHeaderActions}>{batchSiblings.prevVideoId ? <Link className={styles.iconButton} href={`/videos/${batchSiblings.prevVideoId}`} title="Previous video"><ChevronLeft size={16} /></Link> : null}{batchSiblings.nextVideoId ? <Link className={styles.iconButton} href={`/videos/${batchSiblings.nextVideoId}`} title="Next video"><ChevronRight size={16} /></Link> : null}{capabilities.editable ? <button className={styles.toolbarButton} type="button" onClick={onEdit}><Edit3 size={13} />Edit process</button> : null}{capabilities.canRetry ? <RetryButton blocker={capabilities.retryBlocker} onAction={onAction} /> : null}{capabilities.canCancel ? <button className={styles.toolbarButton} type="button" onClick={() => onAction('cancel')}><StopCircle size={13} />Cancel</button> : null}</div>
  </header>;
}
