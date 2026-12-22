'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { BellRing, CircleAlert, ShieldCheck, X } from 'lucide-react';
import styles from './wall/ChannelWall.module.css';

const POLL_MS = 10_000;

function sentence(summary = {}) {
  const parts = [
    summary.saved && `${summary.saved} saved`, summary.checked && `${summary.checked} checked`, summary.unchanged && `${summary.unchanged} already up to date`,
    summary.failed && `${summary.failed} not changed`, summary.canceled && `${summary.canceled} canceled`,
  ].filter(Boolean);
  return parts.join(', ') || 'nothing to do';
}

/**
 * The server's report back: when a batch of description edits is finished,
 * a notice appears wherever you are in the console (and as a system
 * notification, if you allowed them). Dismissing it marks it read.
 */
export default function EditReports({ onOpen }) {
  const [reports, setReports] = useState([]);
  const [canNotify, setCanNotify] = useState('');
  const announced = useRef(new Set());

  const load = useCallback(async () => {
    try {
      const response = await fetch('/api/control/operations/video-edits?view=status', { cache: 'no-store' });
      if (!response.ok) return;
      const { reports: list = [] } = await response.json();
      setReports(list);
      if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        for (const report of list) {
          if (announced.current.has(report.id)) continue;
          announced.current.add(report.id);
          try { new Notification('Description edits finished', { body: sentence(report.summary), tag: report.id }); } catch { /* not allowed here */ }
        }
      } else list.forEach((report) => announced.current.add(report.id));
    } catch { /* the server is unreachable: try again next time */ }
  }, []);
  useEffect(() => {
    setCanNotify(typeof Notification === 'undefined' ? '' : Notification.permission);
    load();
    const timer = setInterval(() => { if (!document.hidden) load(); }, POLL_MS);
    return () => clearInterval(timer);
  }, [load]);

  async function dismiss(batchId) {
    setReports((list) => list.filter((report) => report.id !== batchId));
    await fetch('/api/control/operations/video-edits', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'seen', batchId }) }).catch(() => {});
  }

  if (!reports.length) return null;
  return <div className={styles.reports} role="status" aria-live="polite">
    {reports.slice(0, 3).map((report) => {
      const needsYou = report.summary?.needsYou || 0;
      return <div key={report.id} className={`${styles.report} ${report.summary?.failed ? styles.reportWarn : ''}`}>
        {report.summary?.failed ? <CircleAlert size={16} aria-hidden="true" /> : <ShieldCheck size={16} aria-hidden="true" />}
        <div>
          <strong>Server finished {report.total} description edit{report.total === 1 ? '' : 's'}</strong>
          <small>{sentence(report.summary)}{needsYou ? `; ${needsYou} need${needsYou === 1 ? 's' : ''} you` : ''}</small>
          {report.summary?.failures?.slice(0, 3).map((item) => <small key={item.id} className={styles.reportFailure}>{item.remoteId}: {item.error}</small>)}
          <div className={styles.reportActions}>
            <button type="button" className={styles.button} onClick={() => { onOpen?.(); dismiss(report.id); }}>Open Channel wall</button>
            {canNotify === 'default' ? <button type="button" className={styles.button} onClick={async () => setCanNotify(await Notification.requestPermission())}><BellRing size={13} />Notify me next time</button> : null}
          </div>
        </div>
        <button type="button" className={styles.reportClose} onClick={() => dismiss(report.id)} aria-label="Dismiss"><X size={14} /></button>
      </div>;
    })}
  </div>;
}
