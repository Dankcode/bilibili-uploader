/**
 * YouTube accounts on the upload computer (scripts/python/studio_accounts.py):
 * one Firefox profile per Google account. The app starts switch / back /
 * sign-in runs, reports their progress, and serves the live screen used to
 * sign in from another computer (scripts/python/studio_remote.py).
 */
import { execFile, spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const SCRIPT = () => path.join(process.cwd(), 'scripts', 'python', 'studio_accounts.py');
const REMOTE = () => path.join(process.cwd(), 'scripts', 'python', 'studio_remote.py');
const python = () => process.env.PYTHON_BIN || 'python3';
const ID = /^[a-z0-9][a-z0-9-]{1,40}$/;
const KEYS = new Set(['Return', 'Tab', 'shift+Tab', 'BackSpace', 'Escape', 'Up', 'Down', 'Left', 'Right', 'space', 'ctrl+a', 'Delete']);

export function accountsDir() {
  const configured = process.env.YOUTUBE_STUDIO_ACCOUNTS_DIR || '~/.local/share/videops/studio-accounts';
  return path.resolve(configured.replace(/^~(?=$|\/)/, os.homedir()));
}

function readRegistry() {
  try { return JSON.parse(fs.readFileSync(path.join(accountsDir(), 'accounts.json'), 'utf8')); } catch { return {}; }
}

/** The registry as the app shows it: no profile paths. */
export function listStudioAccounts() {
  const data = readRegistry();
  const signin = data.signin && new Date(data.signin.expiresAt) > new Date() ? data.signin : null;
  return {
    active: data.active || '',
    previous: data.previous || '',
    signin,
    accounts: Object.entries(data.accounts || {})
      .map(([id, account]) => ({
        id, label: account.label || id, channelName: account.channelName || '', status: account.status || '',
        createdAt: account.createdAt || '', signedInAt: account.signedInAt || '', lastUsedAt: account.lastUsedAt || '',
        channelCheck: Boolean(account.badge), channelId: account.channelId || '', channelCheckedAt: account.channelCheckedAt || '',
      }))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    run: runSummary(),
  };
}

// One account run at a time per app process; the Python side also takes the
// Studio desktop lock, so it never fights an upload.
let current = null;

function runSummary() {
  if (!current) return null;
  return { action: current.action, accountId: current.accountId, startedAt: current.startedAt, running: current.running,
    result: current.result, events: current.events.slice(-12) };
}

export function startAccountRun(action, { accountId = '', label = '' } = {}) {
  if (current?.running) throw Object.assign(new Error(`An account ${current.action} is already running`), { status: 409 });
  let args;
  if (action === 'switch') {
    if (!ID.test(accountId)) throw Object.assign(new Error('Pick an account to switch to'), { status: 400 });
    args = ['switch', accountId];
  } else if (action === 'back') {
    args = ['back'];
  } else if (action === 'new') {
    const name = String(label || '').trim().slice(0, 60);
    if (!name) throw Object.assign(new Error('Give the new account a name'), { status: 400 });
    if (!ID.test(accountId)) accountId = newAccountId(name);
    args = ['new', name, accountId];
  } else {
    throw Object.assign(new Error('Unknown account action'), { status: 400 });
  }
  const run = { action, accountId, startedAt: new Date().toISOString(), running: true, result: null, events: [] };
  const child = spawn(python(), [SCRIPT(), ...args], { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
  run.child = child;
  let buffer = '';
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      const match = line.match(/^STUDIO_(EVENT|RESULT) (.+)$/);
      if (!match) continue;
      try {
        const data = JSON.parse(match[2]);
        if (match[1] === 'RESULT') run.result = data; else run.events.push({ at: new Date().toISOString(), ...data });
      } catch { /* not ours */ }
    }
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000); });
  child.on('close', (code) => {
    run.running = false;
    if (!run.result) run.result = { ok: false, error: `Stopped (exit ${code})${stderr ? `: ${stderr.trim().split('\n').pop()}` : ''}` };
  });
  child.on('error', (error) => { run.running = false; run.result = { ok: false, error: error.message }; });
  current = run;
  return { ...listStudioAccounts(), ...(action === 'new' ? { accountId, signInPath: signInPath(accountId) } : {}) };
}

export function signInPath(accountId) {
  return `/?view=accounts&signin=${encodeURIComponent(accountId)}`;
}

/** Same rule as studio_accounts.slug(): lowercase words joined by '-', made unique. */
export function newAccountId(label, existing = Object.keys(readRegistry().accounts || {})) {
  const base = String(label).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'account';
  let candidate = base.length >= 2 ? base : `${base}-account`;
  for (let number = 2; existing.includes(candidate); number += 1) candidate = `${base}-${number}`;
  return candidate;
}

function runPython(script, args, { input, encoding = 'utf8', timeout = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(python(), [script, ...args], { encoding, timeout, maxBuffer: 20 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(new Error(String(stderr || error.message).trim().split('\n').pop()), { status: error.code === 3 ? 409 : 500 }));
      else resolve(stdout);
    });
    if (input !== undefined) { child.stdin.write(input); }
    child.stdin.end();
  });
}

export async function cancelSignin() {
  if (current?.running && current.action === 'new') current.child.kill('SIGTERM');
  await runPython(SCRIPT(), ['cancel-signin']);
  return listStudioAccounts();
}

export function screenJpeg(width = 1280) {
  const size = Math.max(320, Math.min(2560, Number(width) || 1280));
  return runPython(REMOTE(), ['shot', String(size)], { encoding: 'buffer', timeout: 15000 });
}

/** Click, type or press a key on the upload computer. Only during a sign-in (checked in Python). */
export async function screenInput(body = {}) {
  if (body.action === 'click') {
    const fx = Number(body.fx); const fy = Number(body.fy);
    if (!(fx >= 0 && fx <= 1 && fy >= 0 && fy <= 1)) throw Object.assign(new Error('Click outside the screen'), { status: 400 });
    await runPython(REMOTE(), ['click', fx.toFixed(4), fy.toFixed(4)]);
  } else if (body.action === 'type') {
    const text = String(body.text ?? '');
    if (!text || text.length > 500) throw Object.assign(new Error('Type 1–500 characters'), { status: 400 });
    await runPython(REMOTE(), ['type'], { input: text, timeout: 60000 });
  } else if (body.action === 'key') {
    if (!KEYS.has(body.key)) throw Object.assign(new Error('Unsupported key'), { status: 400 });
    await runPython(REMOTE(), ['key', body.key]);
  } else {
    throw Object.assign(new Error('Unknown screen action'), { status: 400 });
  }
  return { ok: true };
}
