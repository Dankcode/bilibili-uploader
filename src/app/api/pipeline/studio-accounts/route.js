import { withOperator } from '../../../../lib/agent/auth.js';
/**
 * /api/pipeline/studio-accounts — YouTube accounts on the upload computer.
 * GET                                       → { active, previous, signin, accounts[], run }
 * POST { action: 'switch', accountId }      → switch to that account's browser profile
 * POST { action: 'back' }                   → switch back to the previous account
 * POST { action: 'new', label }             → new account; returns signin.signInPath to open
 * POST { action: 'cancel-signin' }
 */
import { NextResponse } from 'next/server';
import { cancelSignin, listStudioAccounts, startAccountRun } from '../../../../lib/studio/accounts.js';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function handleGET() {
  return NextResponse.json(listStudioAccounts(), { headers: { 'Cache-Control': 'no-store' } });
}

async function handlePOST(request) {
  let body = {};
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Send JSON' }, { status: 400 }); }
  try {
    if (body.action === 'cancel-signin') return NextResponse.json(await cancelSignin());
    return NextResponse.json(startAccountRun(body.action, { accountId: String(body.accountId || ''), label: String(body.label || '') }), { status: 202 });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: error.status || 500 });
  }
}

export const GET = withOperator(handleGET);
export const POST = withOperator(handlePOST);
