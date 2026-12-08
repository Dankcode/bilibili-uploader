'use client';

import { useEffect, useState } from 'react';
import { Copy, ExternalLink, RotateCcw, X } from 'lucide-react';
import CorrectionsReview from './CorrectionsReview';
import ReceiptDialog from './ReceiptDialog';
import Section from '../ui/Section';
import ErrorText from '../ui/ErrorText';
import StepScreenshots from './StepScreenshots';
import { STATUS_TEXT, humanDuration, rerunDescription, stepDescription } from './stepInfo';
import styles from '../../app/page.module.css';

/**
 * Run the process again from this step. Says what will be redone before the
 * click, asks once to confirm, and handles the one case that needs a person:
 * an upload that was sent but never confirmed.
 */
function RerunFromHere({ node, nodes, canRerun, onRerun }) {
  const [confirming, setConfirming] = useState(false);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!canRerun || !node.stepId || node.stepId < 0) return null;
  const later = nodes.slice(nodes.findIndex((item) => item.id === node.id) + 1);
  const receipt = node.rerunReceipt;
  async function run(extra = {}) {
    setBusy(true);
    try { if (await onRerun(node.stepId, extra) !== false) setConfirming(false); } finally { setBusy(false); }
  }
  return <div className={styles.rerunPanel}>
    <div>
      <strong>Run again from here</strong>
      <p>{rerunDescription(node)}</p>
      <p className={styles.rerunSteps}>Runs: <b>{node.label}</b>{later.map((item) => <span key={item.id}> → {item.label}</span>)}</p>
      {node.uploaded ? <p className={styles.rerunNote}>On YouTube{node.uploaded.url ? <> as <a href={node.uploaded.url} target="_blank" rel="noreferrer">{node.uploaded.url}</a></> : ''}. It won’t be posted twice.</p> : null}
    </div>
    {asking ? <ReceiptDialog receipt={receipt} actionLabel="run again" onClose={() => setAsking(false)} onAnswer={async (resolution, answerUrl) => { if (await onRerun(node.stepId, { settleReceipt: { id: receipt.id, resolution, url: answerUrl } }) !== false) setAsking(false); }} /> : null}
    {confirming ? <div className={styles.rerunButtons}>
      <button className={styles.buttonPrimary} type="button" disabled={busy} onClick={() => run()}><RotateCcw size={13} />{busy ? 'Queuing…' : `Run ${later.length + 1} step${later.length ? 's' : ''}`}</button>
      <button className={styles.toolbarButton} type="button" disabled={busy} onClick={() => setConfirming(false)}>Cancel</button>
    </div> : <div className={styles.rerunButtons}>
      <button className={styles.toolbarButton} type="button" onClick={() => (receipt ? setAsking(true) : setConfirming(true))}>{receipt ? <span className={styles.retryAttentionDot} aria-hidden="true" /> : null}<RotateCcw size={13} />Run again from here</button>
    </div>}
  </div>;
}

export default function NodeInspector({ node, nodes = [], videoId, jobId, canApproveCorrections, canRerun = false, onRerun, onClose, onRefresh }) {
  const [log, setLog] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    setError('');
    if (!node?.hasLog || !node.stepId) { setLog(''); return; }
    fetch(`/api/control/operations/videos/${videoId}/process/steps/${node.stepId}/log`, { cache: 'no-store' })
      .then((response) => response.ok ? response.json() : Promise.reject(new Error('Could not load the step log.')))
      .then((payload) => setLog(payload.log || ''))
      .catch((loadError) => setError(loadError.message));
  }, [node, videoId]);
  if (!node) return null;
  const copy = (value) => navigator.clipboard?.writeText(String(value || '')).catch(() => {});
  const duration = humanDuration(node);
  const facts = [STATUS_TEXT[node.status] || node.status, node.attempt > 1 ? `try ${node.attempt}` : '', duration, node.status === 'running' ? `${Math.round(node.progress || 0)}%` : ''].filter(Boolean).join(' · ');
  const metrics = Object.entries(node.metrics || {}).filter(([key]) => !['role', 'adapterId', 'durationMs'].includes(key));
  const logLines = log ? log.split('\n').filter(Boolean) : [];
  return <aside className={styles.nodeInspector} aria-label={`${node.label} details`}>
    <div className={styles.nodeInspectorHeader}><div><span className={styles.eyebrow}>{node.role}</span><h2>{node.label}</h2></div><button className={styles.iconButton} type="button" onClick={onClose} aria-label="Close step details"><X size={16} /></button></div>
    <p className={`${styles.inspectorStatus} ${node.status === 'failed' ? styles.inspectorStatusFailed : ''}`}>{facts}</p>
    <p className={styles.inspectorPurpose}>{stepDescription(node)}</p>
    {node.status === 'failed' && node.error ? <ErrorText as="p" className={styles.inspectorError} title="Full text is in the step log below" text={node.error} /> : null}
    <StepScreenshots screenshots={node.screenshots} failed={node.status === 'failed'} />
    {node.status === 'running' && node.progressNote ? <p className={styles.inspectorPurpose}>{node.progressNote}</p> : null}

    <RerunFromHere node={node} nodes={nodes} canRerun={canRerun} onRerun={onRerun} />
    {canApproveCorrections && node.adapterId === 'ocrContext' ? <CorrectionsReview node={node} jobId={jobId} onApproved={onRefresh} /> : null}
    {error ? <p className={styles.rowError}>{error}</p> : null}

    {node.assets?.length ? <Section id="inspector.outputs" defaultOpen title="Outputs" description="Files saved by this step." summary={`${node.assets.length}`}>
      <div className={styles.inspectorAssets}>{node.assets.map((asset) => <a href={asset.href} target="_blank" rel="noreferrer" key={asset.id}>{asset.kind}<ExternalLink size={12} /></a>)}</div>
    </Section> : null}
    {logLines.length ? <Section key={`log-${node.id}`} title="Step log" description="Newest at the bottom." summary={`${logLines.length} lines`} attention={node.status === 'failed'} tone={node.status === 'failed' ? 'danger' : ''}>
      <pre className={styles.inspectorLog}>{logLines.slice(-80).join('\n')}</pre>
    </Section> : null}
    <Section id="inspector.tech" title="Technical details" description="IDs and metrics.">
      <dl className={styles.inspectorFacts}>
        <div><dt>Step ID</dt><dd><button type="button" onClick={() => copy(node.stepId)}>{node.stepId}<Copy size={12} /></button></dd></div>
        <div><dt>Adapter</dt><dd>{node.role}:{node.adapterId}</dd></div>
        {node.startedAt ? <div><dt>Started</dt><dd>{new Date(node.startedAt).toLocaleString()}</dd></div> : null}
        {metrics.map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{String(value)}</dd></div>)}
      </dl>
    </Section>
  </aside>;
}
