'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeftRight, Copy, Eye, EyeOff, LogIn, Plus, RefreshCw, Undo2, X } from 'lucide-react';
import styles from '../app/page.module.css';

const STATUS = { ready: ['Signed in', styles.statusOk], signing_in: ['Signing in', styles.statusRunning], not_signed_in: ['Not signed in', styles.statusWarn] };
const KEYS = [['Return', 'Enter'], ['Tab', 'Tab'], ['shift+Tab', '⇧Tab'], ['BackSpace', '⌫'], ['Escape', 'Esc'], ['ctrl+a', 'Select all']];

async function call(url, options) {
  const response = await fetch(url, { cache: 'no-store', ...options, headers: { 'Content-Type': 'application/json', ...(options?.headers || {}) } });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `Request failed (${response.status})`);
  return payload;
}

function when(iso) {
  const date = new Date(iso);
  return iso && !Number.isNaN(date.getTime()) ? date.toLocaleString() : '—';
}

/** The upload computer's screen, live. Click on it; type and press keys below it. */
function RemoteScreen({ onError }) {
  const [tick, setTick] = useState(0);
  const [text, setText] = useState('');
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const imageRef = useRef(null);
  useEffect(() => { const timer = setInterval(() => setTick((value) => value + 1), 1000); return () => clearInterval(timer); }, []);
  const send = async (body) => {
    setBusy(true);
    try { await call('/api/control/pipeline/studio-accounts/screen', { method: 'POST', body: JSON.stringify(body) }); setTick((value) => value + 1); }
    catch (error) { onError(error.message); }
    finally { setBusy(false); }
  };
  const click = (event) => {
    const rect = imageRef.current.getBoundingClientRect();
    send({ action: 'click', fx: (event.clientX - rect.left) / rect.width, fy: (event.clientY - rect.top) / rect.height });
  };
  const type = async (event) => {
    event.preventDefault();
    if (!text) return;
    const value = text;
    setText('');
    await send({ action: 'type', text: value });
  };
  return <div className={styles.remoteScreen}>
    {/* eslint-disable-next-line @next/next/no-img-element, jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/click-events-have-key-events */}
    <img ref={imageRef} src={`/api/control/pipeline/studio-accounts/screen?w=1600&t=${tick}`} alt="The upload computer's screen. Click to click there." onClick={click} />
    <form className={styles.remoteControls} onSubmit={type} autoComplete="off">
      <label className={styles.remoteType}>
        <input type={show ? 'text' : 'password'} value={text} onChange={(event) => setText(event.target.value)} placeholder="Type here, then Send (goes into the field you clicked)" autoComplete="off" spellCheck={false} />
        <button type="button" className={styles.iconButton} onClick={() => setShow((value) => !value)} aria-label={show ? 'Hide text' : 'Show text'}>{show ? <EyeOff size={14} /> : <Eye size={14} />}</button>
      </label>
      <button type="submit" className={styles.buttonPrimary} disabled={busy || !text}>Send</button>
      {KEYS.map(([key, label]) => <button key={key} type="button" className={styles.toolbarButton} disabled={busy} onClick={() => send({ action: 'key', key })}>{label}</button>)}
    </form>
    <small className={styles.remoteNote}>What you type goes straight to the upload computer and is not saved anywhere. The browser there never stores the password.</small>
  </div>;
}

/**
 * YouTube accounts on the upload computer. Studio uploads go to the active
 * one. Switching closes the browser there and opens that account's own
 * profile; a new account opens Google sign-in, which you complete through the
 * live screen (the sign-in link).
 */
export default function StudioAccounts({ signinParam = '' }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [label, setLabel] = useState('');
  const [copied, setCopied] = useState(false);

  const load = useCallback(async () => {
    try { setData(await call('/api/control/pipeline/studio-accounts')); setError(''); }
    catch (loadError) { setError(loadError.message); }
  }, []);
  useEffect(() => { load(); const timer = setInterval(load, 2000); return () => clearInterval(timer); }, [load]);

  const act = async (body) => {
    setError('');
    try { setData(await call('/api/control/pipeline/studio-accounts', { method: 'POST', body: JSON.stringify(body) })); }
    catch (actError) { setError(actError.message); }
  };

  const accounts = data?.accounts || [];
  const active = accounts.find((account) => account.id === data?.active);
  const previous = accounts.find((account) => account.id === data?.previous);
  const running = Boolean(data?.run?.running);
  const signin = data?.signin;
  const link = signin && typeof window !== 'undefined' ? `${window.location.origin}${signin.signInPath}` : '';
  const lastEvent = data?.run?.events?.at(-1);

  return <section className={styles.studioRuns}>
    <header className={styles.studioRunsHeader}>
      <div>
        <strong>{active ? <>Studio uploads go to <b>{active.label}</b>{active.channelName ? ` · ${active.channelName}` : ''}</> : accounts.length ? 'No account in use yet' : 'No accounts yet'}</strong>
        <small>Each account has its own browser profile on the upload computer. Switching closes the browser there and opens the other profile; it waits while an upload is using the screen.</small>
      </div>
      <button type="button" className={styles.toolbarButton} onClick={load}><RefreshCw size={13} />Refresh</button>
    </header>
    {error ? <div className={styles.inlineError} role="alert">{error}</div> : null}
    {data?.run ? <div className={data.run.running ? styles.inlineNotice : data.run.result?.ok ? styles.inlineNotice : styles.inlineError}>
      {data.run.running ? `${data.run.action === 'new' ? 'Signing in' : 'Switching'}… ${lastEvent?.note || lastEvent?.message || ''}` : data.run.result?.ok ? 'Done.' : data.run.result?.error}
      {!data.run.running && data.run.result?.needsSignin ? <> <button type="button" className={styles.toolbarButton} onClick={() => act({ action: 'new', accountId: data.run.result.accountId, label: accounts.find((item) => item.id === data.run.result.accountId)?.label || 'YouTube account' })}><LogIn size={12} />Sign in now</button></> : null}
    </div> : null}

    {signin ? <div className={styles.signinPanel}>
      <div className={styles.signinHeader}>
        <div><strong>Sign in “{signin.label}” on the upload computer</strong><small>Click the email box below, type, Send, then Enter. Open until {new Date(signin.expiresAt).toLocaleTimeString()}.</small></div>
        <div className={styles.screenshotActions}>
          {link ? <button type="button" className={styles.toolbarButton} onClick={() => navigator.clipboard?.writeText(link).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); })}><Copy size={12} />{copied ? 'Copied' : 'Copy sign-in link'}</button> : null}
          <button type="button" className={styles.toolbarButton} onClick={() => act({ action: 'cancel-signin' })}><X size={12} />Cancel sign-in</button>
        </div>
      </div>
      {signinParam && signinParam !== signin.accountId ? <p className={styles.inlineError}>This link was for another sign-in, which has ended. This is the one open now.</p> : null}
      <RemoteScreen onError={setError} />
    </div> : signinParam ? <p className={styles.inlineNotice}>That sign-in has finished or expired. {accounts.find((item) => item.id === signinParam)?.status === 'ready' ? 'The account is signed in.' : 'Start it again below.'}</p> : null}

    <div className={styles.studioRunsToolbar}>
      <div className={styles.studioRunsFilters}>
        <button type="button" className={styles.toolbarButton} disabled={!previous || running} onClick={() => act({ action: 'back' })} title={previous ? `Switch back to ${previous.label}` : 'No previous account'}><Undo2 size={13} />Switch back{previous ? ` to ${previous.label}` : ''}</button>
      </div>
      <form className={styles.studioRunsBulk} onSubmit={(event) => { event.preventDefault(); if (label.trim()) { act({ action: 'new', label: label.trim() }); setLabel(''); } }}>
        <input className={styles.accountInput} value={label} onChange={(event) => setLabel(event.target.value)} placeholder="New account name, e.g. Prisma Whispers" maxLength={60} />
        <button type="submit" className={styles.buttonPrimary} disabled={!label.trim() || running}><Plus size={13} />Add account</button>
      </form>
    </div>

    <table className={styles.learnTable}>
      <thead><tr><th>Account</th><th>Channel</th><th>Status</th><th>Channel check</th><th>Last used</th><th /></tr></thead>
      <tbody>
        {accounts.map((account) => {
          const [text, tone] = STATUS[account.status] || [account.status || '—', styles.statusMuted];
          const isActive = account.id === data?.active;
          return <tr key={account.id} className={isActive ? styles.accountActive : ''}>
            <td><strong>{account.label}</strong>{isActive ? <small>In use for Studio uploads</small> : null}</td>
            <td>{account.channelName || '—'}</td>
            <td><span className={`${styles.statusPill} ${tone}`}>{text}</span></td>
            <td>{account.channelCheck ? 'Saved' : <small>None: uploads can’t confirm the channel</small>}</td>
            <td><small>{when(account.lastUsedAt)}</small></td>
            <td className={styles.accountActions}>
              <button type="button" className={styles.toolbarButton} disabled={isActive || running || account.status !== 'ready'} onClick={() => act({ action: 'switch', accountId: account.id })}><ArrowLeftRight size={12} />Use this</button>
              <button type="button" className={styles.toolbarButton} disabled={running} onClick={() => act({ action: 'new', accountId: account.id, label: account.label })}><LogIn size={12} />Sign in again</button>
            </td>
          </tr>;
        })}
        {data && !accounts.length ? <tr><td colSpan="6"><p className={styles.processEmpty}>Add the first account: it opens Google sign-in on the upload computer, and you finish it here.</p></td></tr> : null}
      </tbody>
    </table>
  </section>;
}
