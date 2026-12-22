'use client';

import { channelColor } from '../ui/ChannelTag';
import { WALL_STATES, currentStep, jobProgress } from '../../lib/operations/channelWall.js';
import { routeText, shortTime, stepName } from './format.js';
import styles from './ChannelWall.module.css';

/** What the tile's screen says: the one thing worth knowing about this account now. */
function headline(account) {
  const { work } = account;
  if (work.you.length) return { title: work.you[0].title, note: work.you[0].status === 'review' ? 'Waiting for your review' : work.you[0].headline };
  if (work.running.length) return { title: work.running[0].title, note: stepName(currentStep(work.running[0])?.step), progress: jobProgress(work.running[0]) };
  if (!account.ready) return { title: 'Not signed in', note: account.api?.lastError || 'Uploads wait until this account is connected.' };
  if (work.hermes.length) return { title: work.hermes[0].title, note: work.hermes[0].nextAction || work.hermes[0].headline };
  if (work.queued.length) return { title: work.queued[0].title, note: work.queued[0].scheduledFor ? `Starts ${shortTime(work.queued[0].scheduledFor)}` : 'Starts when a worker is free' };
  return { title: 'Nothing queued', note: work.recent.length ? `Last activity ${shortTime(work.recent[0].updatedAt)}` : 'No recent videos' };
}

export default function AccountTile({ account, compact, opened, onOpen }) {
  const now = headline(account);
  return <button type="button" className={`${compact ? styles.row : styles.tile} ${opened ? styles.opened : ''}`} style={{ '--channel': channelColor({ kind: 'api', color: account.color }) }} onClick={() => onOpen(account.key)}>
    <span className={styles.tileName}><i aria-hidden="true" /><strong title={account.title}>{account.title}</strong></span>
    <span className={`${styles.state} ${styles[`state_${account.state}`]}`}>{WALL_STATES[account.state]}</span>
    <span className={styles.screen}>
      <b>{now.title}</b>
      <small>{now.note}</small>
      {now.progress !== undefined ? <span className={styles.bar} role="progressbar" aria-valuenow={now.progress} aria-valuemin={0} aria-valuemax={100} aria-label="Progress"><i style={{ width: `${now.progress}%` }} /></span> : null}
    </span>
    <span className={styles.tileFoot}><span>{routeText(account)}</span><span>{account.work.running.length} running, {account.work.queued.length} queued</span></span>
  </button>;
}
