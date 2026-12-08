'use client';

import { useCallback, useEffect, useState } from 'react';
import { Brain, RotateCcw } from 'lucide-react';
import Section from './ui/Section';
import styles from '../app/page.module.css';

const FIX_TEXT = {
  dismiss_popup: 'click the popup’s Cancel',
  open_studio_tab: 'open Studio in a new tab',
  restart_browser: 'restart the browser and run again',
  wait_for_human: 'wait for you',
  defer: 'wait until tomorrow',
};

function when(iso) {
  const date = new Date(iso);
  return iso && !Number.isNaN(date.getTime()) ? date.toLocaleString() : '';
}

/**
 * What the Studio uploader learned by itself: screens it recognised and how
 * it fixed them, and buttons it re-captured from their label. Each can be
 * forgotten, which puts the calibrated button (or the default fix) back.
 */
export default function StudioLearning({ refreshKey = 0 }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const response = await fetch('/api/control/pipeline/studio-learning', { cache: 'no-store' });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || 'Could not load what the uploader learned');
      setData(payload);
      setError('');
    } catch (loadError) { setError(loadError.message); }
  }, []);
  useEffect(() => { load(); }, [load, refreshKey]);

  async function forget(body) {
    const response = await fetch('/api/control/pipeline/studio-learning', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const payload = await response.json();
    if (response.ok) setData(payload); else setError(payload.error || 'Could not forget it');
  }

  const situations = data?.situations || [];
  const templates = data?.templates || [];
  const summary = data ? `${situations.length} screen${situations.length === 1 ? '' : 's'} · ${templates.length} button${templates.length === 1 ? '' : 's'}` : '';
  return <Section id="studio.learning" title="What the uploader learned" description="Screens it recognised and fixed, and buttons it re-captured by reading their label." summary={summary}>
    {error ? <div className={styles.inlineError}>{error}</div> : null}
    {data && !situations.length && !templates.length ? <p className={styles.processEmpty}>Nothing yet. When a run meets an unexpected screen or a button that looks different, it shows up here.</p> : null}
    {situations.length ? <table className={styles.learnTable}>
      <thead><tr><th>Screen</th><th>Fix</th><th>Seen</th><th>Fixed</th><th>Didn’t fix</th><th>Last</th><th /></tr></thead>
      <tbody>{situations.map((item) => <tr key={item.id}>
        <td><strong>{item.description || item.id}</strong>{item.evidence ? <small>“{item.evidence}”</small> : null}</td>
        <td>{FIX_TEXT[item.fix] || item.fix}{item.fixed >= 1 && item.unfixed <= item.fixed ? <small>applied at once now</small> : null}</td>
        <td>{item.seen || 0}</td><td>{item.fixed || 0}</td><td>{item.unfixed || 0}</td>
        <td><small>{when(item.lastAt)}{item.lastStage ? ` · ${item.lastStage.replace(/_/g, ' ')}` : ''}</small></td>
        <td><button type="button" className={styles.toolbarButton} onClick={() => forget({ situation: item.id })} title="Clear this record; the default fix stays"><RotateCcw size={12} />Reset</button></td>
      </tr>)}</tbody>
    </table> : null}
    {templates.length ? <ul className={styles.learnTemplates}>{templates.map((item) => <li key={item.name}>
      {item.available
        // eslint-disable-next-line @next/next/no-img-element
        ? <img src={`/api/control/pipeline/studio-learning?template=${encodeURIComponent(item.name)}`} alt={`Learned ${item.name}`} />
        : <span className={styles.studioRunFileOther}>missing</span>}
      <div><strong><Brain size={12} /> {item.name.replace(/_/g, ' ')}</strong><small>re-learned {item.count}× · {when(item.learnedAt)}</small></div>
      <button type="button" className={styles.toolbarButton} onClick={() => forget({ template: item.name })} title="Go back to the calibrated button"><RotateCcw size={12} />Forget</button>
    </li>)}</ul> : null}
  </Section>;
}
