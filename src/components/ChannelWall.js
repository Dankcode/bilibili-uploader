'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Columns3, LayoutGrid, Plus, RefreshCw, Rows3, Search, Square, X } from 'lucide-react';
import Section from './ui/Section';
import AccountPane, { JobList } from './wall/AccountPane';
import AccountTile from './wall/AccountTile';
import { channelColor } from './ui/ChannelTag';
import { WALL_STATES, buildChannelWall, countStates, filterAccounts } from '../lib/operations/channelWall.js';
import styles from './wall/ChannelWall.module.css';

const POLL_MS = 5000;
const STORAGE_KEY = 'videops.wall';
// Unfinished work is asked for by status, so a long history never pushes it out of the list.
const JOB_QUERIES = ['status=running&limit=100', 'status=queued&limit=100', 'status=review&limit=100', 'status=failed&limit=50', 'limit=50'];

async function call(url, options) {
  const response = await fetch(`/api/control/${url}`, { cache: 'no-store', ...options, headers: { 'Content-Type': 'application/json', ...(options?.headers || {}) } });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `Request failed (${response.status})`);
  return payload;
}

/**
 * Every YouTube account on one screen. Tiles summarise; opening one adds a
 * tab, and opened tabs can be read one at a time or side by side.
 */
export default function ChannelWall({ attention, onNavigate, onOpenProcess }) {
  const [data, setData] = useState(null);
  const [errors, setErrors] = useState([]);
  const [tabs, setTabs] = useState([]);
  const [current, setCurrent] = useState('');
  const [compact, setCompact] = useState(false);
  const [split, setSplit] = useState(false);
  const [state, setState] = useState('all');
  const [search, setSearch] = useState('');
  const restored = useRef(false);
  const loading = useRef(false);

  useEffect(() => {
    try {
      const saved = JSON.parse(window.localStorage.getItem(STORAGE_KEY) || '{}');
      if (Array.isArray(saved.tabs)) setTabs(saved.tabs.filter((key) => typeof key === 'string'));
      setCompact(Boolean(saved.compact)); setSplit(Boolean(saved.split));
    } catch { /* storage unavailable */ }
  }, []);
  useEffect(() => {
    if (!restored.current) { restored.current = true; return; }
    try { window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ tabs, compact, split })); } catch { /* storage unavailable */ }
  }, [tabs, compact, split]);

  const load = useCallback(async () => {
    if (loading.current) return;
    loading.current = true;
    // Each source loads on its own: a Studio machine that is off must not hide the API channels.
    const sources = [['API channels', 'operations/youtube-authorizations'], ['Studio accounts', 'pipeline/studio-accounts'], ...JOB_QUERIES.map((query) => ['Jobs', `pipeline/jobs?${query}`])];
    const results = await Promise.allSettled(sources.map(([, url]) => call(url)));
    const jobResults = results.slice(2);
    setErrors([...new Set(results.flatMap((result, index) => result.status === 'rejected' ? [`${sources[index][0]} did not load: ${result.reason.message}`] : []))]);
    setData((previous) => ({
      authorizations: results[0].status === 'fulfilled' ? results[0].value.authorizations || [] : previous?.authorizations || [],
      studio: results[1].status === 'fulfilled' ? results[1].value : previous?.studio || null,
      jobs: jobResults.every((result) => result.status === 'fulfilled') ? jobResults.flatMap((result) => result.value.jobs || []) : previous?.jobs || [],
      queueCapped: jobResults[1].status === 'fulfilled' && jobResults[1].value.jobs?.length >= 100,
    }));
    loading.current = false;
  }, []);
  useEffect(() => {
    load();
    const timer = setInterval(() => { if (!document.hidden) load(); }, POLL_MS);
    return () => clearInterval(timer);
  }, [load]);

  const wall = useMemo(() => buildChannelWall({ ...(data || {}), attention }), [data, attention]);
  const counts = useMemo(() => countStates(wall.accounts), [wall]);
  const shown = useMemo(() => filterAccounts(wall.accounts, { state, search }), [wall, state, search]);
  const byKey = useMemo(() => new Map(wall.accounts.map((account) => [account.key, account])), [wall]);
  const opened = tabs.map((key) => byKey.get(key)).filter(Boolean);
  const active = byKey.has(current) && tabs.includes(current) ? current : '';
  const loose = Object.values(wall.unassigned).flat();

  const open = (key) => { setTabs((list) => list.includes(key) ? list : [...list, key]); setCurrent(key); };
  const close = (key) => {
    const rest = opened.map((account) => account.key).filter((item) => item !== key);
    if (key === active) setCurrent(rest[Math.min(opened.findIndex((account) => account.key === key), rest.length - 1)] || '');
    setTabs(rest);
  };
  const retry = async (jobId) => { await call('pipeline/jobs', { method: 'POST', body: JSON.stringify({ action: 'retry', jobId }) }); await load(); };
  const useStudio = async (accountId) => { await call('pipeline/studio-accounts', { method: 'POST', body: JSON.stringify({ action: 'switch', accountId }) }); await load(); };
  const studioRun = data?.studio?.run;
  const checkChannel = async (accountId) => { await call('operations/video-edits', { method: 'POST', body: JSON.stringify({ action: 'check-channel', accountId }) }); setTimeout(load, 4000); };
  // One click: Google consent, then the console finishes the connection when Google returns here.
  const connectApi = async () => {
    const { youtubeAuthorization: status } = await call('settings/connections', { method: 'POST', body: JSON.stringify({ action: 'youtube-login-start-default' }) });
    if (status?.authorizationUrl) window.location.assign(status.authorizationUrl);
    else if (status?.state === 'error') throw new Error(status.message);
    else onNavigate('connections');
  };
  const pane = (account) => <AccountPane key={account.key} account={account} studioRun={studioRun} onOpenProcess={onOpenProcess} onRetry={retry} onNavigate={onNavigate} onUseStudio={useStudio} onCheckChannel={checkChannel} onConnectApi={connectApi} />;

  if (!data) return <p className={styles.empty}>Loading channels…</p>;

  return <section className={styles.wall}>
    <nav className={styles.tabs} aria-label="Open channels">
      <button type="button" className={!active ? styles.tabOn : styles.tab} aria-current={!active ? 'page' : undefined} onClick={() => setCurrent('')}><LayoutGrid size={14} />All channels</button>
      {opened.map((account) => <span key={account.key} className={active === account.key ? styles.tabOn : styles.tab} style={{ '--channel': channelColor({ kind: 'api', color: account.color }) }}>
        <button type="button" onClick={() => setCurrent(account.key)} aria-current={active === account.key ? 'page' : undefined}><i className={styles.dot} aria-hidden="true" /><span>{account.title}</span></button>
        <button type="button" onClick={() => close(account.key)} aria-label={`Close ${account.title}`}><X size={12} /></button>
      </span>)}
      {active && opened.length > 1 ? <button type="button" className={styles.layout} aria-pressed={split} onClick={() => setSplit((value) => !value)}>{split ? <Square size={14} /> : <Columns3 size={14} />}{split ? 'One at a time' : 'Side by side'}</button> : null}
    </nav>

    {errors.map((message) => <p key={message} className={styles.jobError} role="alert">{message}</p>)}
    {studioRun?.running ? <p className={styles.jobNote}>{studioRun.action === 'new' ? 'Signing in to a Studio account…' : 'Switching the Studio account…'}</p> : null}
    {studioRun && !studioRun.running && studioRun.result?.ok === false ? <p className={styles.jobError}>Studio account change failed: {studioRun.result.error}</p> : null}

    {active ? <div className={split && opened.length > 1 ? styles.split : ''}>{split && opened.length > 1 ? opened.map(pane) : pane(byKey.get(active))}</div> : <>
      <div className={styles.toolbar}>
        <div className={styles.filters} role="group" aria-label="Filter by state">
          <button type="button" aria-pressed={state === 'all'} onClick={() => setState('all')}>All {wall.accounts.length}</button>
          {Object.entries(WALL_STATES).filter(([id]) => counts[id] || state === id).map(([id, label]) => <button type="button" key={id} aria-pressed={state === id} onClick={() => setState(id)}>{label} {counts[id]}</button>)}
        </div>
        <div className={styles.tools}>
          <label className={styles.search}><Search size={13} aria-hidden="true" /><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Find a channel" aria-label="Find a channel" /></label>
          <button type="button" className={styles.button} onClick={() => setCompact((value) => !value)}>{compact ? <LayoutGrid size={13} /> : <Rows3 size={13} />}{compact ? 'Tiles' : 'List'}</button>
          <button type="button" className={styles.button} onClick={load} title="Refresh" aria-label="Refresh"><RefreshCw size={13} /></button>
          <button type="button" className={styles.button} onClick={() => onNavigate('accounts')}><Plus size={13} />Add account</button>
        </div>
      </div>

      {data.queueCapped ? <p className={styles.jobNote}>More than 100 jobs are queued. Counts here cover the newest 100.</p> : null}
      {shown.length ? <div className={compact ? styles.rows : styles.grid}>{shown.map((account) => <AccountTile key={account.key} account={account} compact={compact} opened={tabs.includes(account.key)} onOpen={open} />)}</div>
        : <p className={styles.empty}>{wall.accounts.length ? 'No channel matches this filter.' : 'No YouTube accounts yet. Add a Studio account here, or connect one through the API in Connections.'}</p>}

      {loose.length ? <Section id="wall.loose" title="Not tied to an account" description="No channel was recorded for these, e.g. finished Studio uploads." summary={String(loose.length)}><JobList jobs={loose} onOpenProcess={onOpenProcess} onRetry={retry} /></Section> : null}
    </>}
  </section>;
}
