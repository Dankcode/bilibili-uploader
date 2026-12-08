'use client';

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ExternalLink, RotateCcw, X } from 'lucide-react';
import styles from '../../app/page.module.css';

/**
 * The window Retry (or "Run again from here") opens when an earlier upload was
 * sent but YouTube never confirmed it. The person answers one question — did it
 * arrive? — and the answer and the retry go in the same request, so nothing is
 * ever uploaded twice and no attempt is wasted on a retry that cannot work.
 */
export default function ReceiptDialog({ receipt, channelUrl = 'https://studio.youtube.com/', atCap = false, actionLabel = 'retry', onAnswer, onClose }) {
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState('');
  const input = useRef(null);
  useEffect(() => {
    const onKey = (event) => { if (event.key === 'Escape' && !busy) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);
  async function answer(resolution) {
    setBusy(resolution);
    try { await onAnswer(resolution, url.trim()); } finally { setBusy(''); }
  }
  const sent = receipt.updatedAt ? new Date(receipt.updatedAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
  // Portaled to <body>: the header it opens from creates its own stacking and
  // positioning context, which would clip a fixed overlay.
  return createPortal(<div className={styles.modalOverlay} onMouseDown={(event) => event.target === event.currentTarget && !busy && onClose()}>
    <div className={`${styles.recordModal} ${styles.receiptDialog}`} role="dialog" aria-modal="true" aria-labelledby="receipt-dialog-title">
      <div className={styles.modalTitleRow}>
        <div><span className={styles.eyebrow}>Before you {actionLabel}</span><h2 id="receipt-dialog-title">Is the last upload on YouTube?</h2></div>
        <button type="button" className={styles.iconButton} disabled={Boolean(busy)} onClick={onClose} title="Close" aria-label="Close"><X size={17} /></button>
      </div>
      <p className={styles.fieldHint}>
        Attempt #{receipt.id}{receipt.title ? <> (<strong>{receipt.title}</strong>)</> : null}{sent ? `, sent ${sent},` : ''} was never confirmed. Check Studio, including drafts.
      </p>
      <a className={styles.receiptDialogLink} href={channelUrl} target="_blank" rel="noreferrer">Open Studio <ExternalLink size={12} /></a>

      <div className={styles.receiptDialogChoice}>
        <strong>Yes, it’s there</strong>
        <small>Paste the link. No second copy is posted.</small>
        <div className={styles.receiptDialogRow}>
          <input ref={input} className={styles.input} type="url" placeholder="https://youtu.be/…" value={url} onChange={(event) => setUrl(event.target.value)} aria-label="YouTube link of the upload" autoFocus />
          <button type="button" className={styles.buttonSecondary} disabled={Boolean(busy) || !url.trim()} onClick={() => answer('confirm')}>{busy === 'confirm' ? 'Saving…' : 'Use this video'}</button>
        </div>
      </div>

      <div className={styles.receiptDialogChoice}>
        <strong>No, it’s not</strong>
        <small>Upload again.{atCap ? ' Adds one extra attempt.' : ''}</small>
        <div className={styles.receiptDialogRow}>
          <button type="button" className={styles.buttonPrimary} disabled={Boolean(busy)} onClick={() => answer('abandon')}><RotateCcw size={14} />{busy === 'abandon' ? 'Starting…' : (actionLabel === 'retry' ? 'Retry' : 'Run again')}</button>
        </div>
      </div>

      <div className={styles.modalActions}><button type="button" className={styles.buttonSecondary} disabled={Boolean(busy)} onClick={onClose}>Not now</button></div>
    </div>
  </div>, document.body);
}
