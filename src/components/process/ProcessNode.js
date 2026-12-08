'use client';

import { screenshotHeadline } from '../../lib/text/screenshotLinks.js';
import styles from '../../app/page.module.css';

const ROLE = { source: 'SOURCE', processor: 'PROCESS', uploader: 'UPLOAD', gate: 'REVIEW' };
const GLYPH = { ok: '✓', failed: '✕', skipped: '–', running: '⏵', review: '!' };

function duration(node) {
  if (!node.startedAt) return '';
  const end = node.finishedAt ? new Date(node.finishedAt) : new Date();
  const seconds = Math.max(0, Math.round((end - new Date(node.startedAt)) / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export default function ProcessNode({ node, index, total, selected, onSelect }) {
  const pct = Math.max(0, Math.min(100, Math.round(node.progress || 0)));
  const state = `processNode${node.status[0]?.toUpperCase()}${node.status.slice(1)}`;
  const accessibleName = `Step ${index + 1} of ${total}, ${node.label}, ${node.status}, ${pct} percent`;
  return (
    <button
      type="button"
      role="listitem"
      className={`${styles.processNode} ${styles[state] || ''} ${selected ? styles.processNodeSelected : ''}`}
      aria-label={accessibleName}
      onClick={() => onSelect(node.id)}
    >
      <span className={styles.processNodeRole}>{ROLE[node.role] || node.role}</span>
      <strong>{node.label}</strong>
      <span className={styles.processNodeState}><i>{GLYPH[node.status] || '·'}</i>{node.status}{duration(node) ? ` · ${duration(node)}` : ''}{node.attempt > 1 ? ` · try ${node.attempt}` : ''}</span>
      {node.status === 'running' && node.progressNote ? <span className={styles.processNodeNote} title={node.progressNote}>{node.progressNote}</span> : null}
      {node.status === 'failed' && node.error ? <span className={styles.processNodeError}>{screenshotHeadline(node.error)}</span> : null}
      {node.screenshots?.length ? <span className={styles.processNodeShots}>📷 {node.screenshots.length} screenshot{node.screenshots.length === 1 ? '' : 's'} — open step to view</span> : null}
      {node.status === 'running' ? <span className={styles.processNodeProgress} role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow={pct}><i style={{ width: `${pct}%` }} /></span> : null}
    </button>
  );
}
