'use client';

import { useState } from 'react';
import { ArrowLeftRight, KeyRound, PlugZap, ScanSearch, UserRound } from 'lucide-react';
import Section from '../ui/Section';
import { channelColor } from '../ui/ChannelTag';
import { WALL_STATES } from '../../lib/operations/channelWall.js';
import JobRow from './JobRow';
import PublishedVideos from './PublishedVideos';
import { routeText, shortTime } from './format.js';
import styles from './ChannelWall.module.css';

export function JobList({ jobs, empty, onOpenProcess, onRetry }) {
  if (!jobs.length) return <p className={styles.empty}>{empty}</p>;
  return <div>{jobs.map((job) => <JobRow key={job.id} job={job} onOpen={onOpenProcess} onRetry={onRetry} />)}</div>;
}

/** One opened account: what needs attention first, then drop-downs for the rest. */
export default function AccountPane({ account, studioRun, onOpenProcess, onRetry, onNavigate, onUseStudio, onCheckChannel, onConnectApi }) {
  const [error, setError] = useState('');
  const { api, studio, work } = account;
  const flagged = [...work.you, ...work.hermes];
  const list = { onOpenProcess, onRetry };
  const [note, setNote] = useState('');
  const attempt = (action, done = '') => async () => {
    setError(''); setNote('');
    try { await action(); if (done) setNote(done); } catch (actionError) { setError(actionError.message); }
  };
  const use = attempt(() => onUseStudio(studio.id));
  const channelIds = [...new Set([api?.channelId, studio?.channelId].filter(Boolean))];

  return <article className={styles.pane} style={{ '--channel': channelColor({ kind: 'api', color: account.color }) }} aria-label={account.title}>
    <header className={styles.paneHeader}>
      <div><h2><i aria-hidden="true" />{account.title}</h2><small>{routeText(account)}</small></div>
      <span className={`${styles.state} ${styles[`state_${account.state}`]}`}>{WALL_STATES[account.state]}</span>
    </header>
    <div className={styles.actions}>
      {studio && !account.studioActive ? <button type="button" className={styles.button} disabled={studio.status !== 'ready' || Boolean(studioRun?.running)} onClick={use} title="Studio uploads go to this account from now on"><ArrowLeftRight size={13} />Use for Studio uploads</button> : null}
      {studio ? <button type="button" className={styles.button} onClick={() => onNavigate('accounts')}><UserRound size={13} />Studio sign-in</button> : null}
      {api ? <button type="button" className={styles.button} onClick={() => onNavigate('connections')}><PlugZap size={13} />API connection</button>
        : <button type="button" className={styles.button} onClick={attempt(onConnectApi)} title="Opens Google consent; the channel connects when you return"><KeyRound size={13} />Connect API</button>}
      {studio ? <button type="button" className={styles.button} disabled={studio.status !== 'ready'} onClick={attempt(() => onCheckChannel(studio.id), 'Sent to the server: it will open Studio in this account and record its channel, after any upload using the browser.')} title="Opens Studio in this account and records its channel"><ScanSearch size={13} />Check channel</button> : null}
    </div>
    {error ? <p className={styles.jobError} role="alert">{error}</p> : null}
    {note ? <p className={styles.jobNote}>{note}</p> : null}

    {flagged.length ? <Section title="Needs attention" summary={`${work.you.length} for you, ${work.hermes.length} with Hermes`} attention={work.you.length > 0}><JobList jobs={flagged} {...list} /></Section> : null}
    <Section id="wall.running" title="Running now" summary={String(work.running.length)} defaultOpen><JobList jobs={work.running} empty="Nothing is running." {...list} /></Section>
    <Section id="wall.queue" title="Queue" summary={String(work.queued.length)}><JobList jobs={work.queued} empty="The queue is empty." {...list} /></Section>
    <Section id="wall.recent" title="Recent" summary={String(work.recent.length)}><JobList jobs={work.recent} empty={api ? 'No recent videos.' : 'Finished Studio uploads are listed under “Not tied to an account” on the wall.'} {...list} /></Section>
    <Section id="wall.published" title="Published videos" description="Edit descriptions through YouTube Studio" summary={channelIds.length ? '' : 'Channel not checked yet'} tone={channelIds.length ? '' : 'warn'}>
      {channelIds.length ? <PublishedVideos channelIds={channelIds} /> : <p className={styles.empty}>Use “Check channel” first, so edits know which channel this Studio account holds.</p>}
    </Section>
    <Section id="wall.backend" title="Backend details" summary={account.ready ? 'Connected' : 'Not connected'} tone={account.ready ? '' : 'warn'}>
      <dl className={styles.facts}>
        {api ? <>
          <div><dt>Google account</dt><dd>{api.emailAddress}</dd></div>
          <div><dt>Channel ID</dt><dd>{api.channelId}</dd></div>
          <div><dt>API access</dt><dd>{api.enabled ? api.status : 'Turned off'}{api.credentialConfigured ? '' : ', no saved credential'}</dd></div>
          <div><dt>Last verified</dt><dd>{shortTime(api.verifiedAt) || 'Never'}</dd></div>
          <div><dt>Uploads recorded</dt><dd>{api.publicationCount}</dd></div>
          {api.lastError ? <div><dt>Last error</dt><dd>{api.lastError}</dd></div> : null}
        </> : null}
        {studio ? <>
          <div><dt>Studio channel ID</dt><dd>{studio.channelId ? `${studio.channelId} (checked ${shortTime(studio.channelCheckedAt)})` : 'Not checked yet'}</dd></div>
          <div><dt>Browser profile</dt><dd>Own profile ({studio.id})</dd></div>
          <div><dt>Studio sign-in</dt><dd>{{ ready: 'Signed in', signing_in: 'Signing in', not_signed_in: 'Not signed in' }[studio.status] || studio.status || 'Unknown'}</dd></div>
          <div><dt>Channel check</dt><dd>{studio.channelCheck ? 'Saved' : 'None, so uploads can’t confirm the channel'}</dd></div>
          <div><dt>Browser last used</dt><dd>{shortTime(studio.lastUsedAt) || 'Never'}</dd></div>
        </> : null}
      </dl>
    </Section>
  </article>;
}
