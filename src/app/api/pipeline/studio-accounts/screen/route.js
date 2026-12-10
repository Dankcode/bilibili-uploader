import { withOperator } from '../../../../../lib/agent/auth.js';
/**
 * The upload computer's screen, for signing in from another computer.
 * GET ?w=1280                        → JPEG
 * POST { action: 'click', fx, fy }   (fractions of the screen)
 * POST { action: 'type', text }      (never logged)
 * POST { action: 'key', key }
 * Input is refused unless a sign-in is open.
 */
import { NextResponse } from 'next/server';
import { screenInput, screenJpeg } from '../../../../../lib/studio/accounts.js';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function handleGET(request) {
  try {
    const jpeg = await screenJpeg(new URL(request.url).searchParams.get('w'));
    return new Response(jpeg, { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' } });
  } catch (error) {
    return NextResponse.json({ error: `Could not capture the upload computer's screen: ${error.message}` }, { status: 500 });
  }
}

async function handlePOST(request) {
  let body = {};
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Send JSON' }, { status: 400 }); }
  try {
    return NextResponse.json(await screenInput(body));
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: error.status || 500 });
  }
}

export const GET = withOperator(handleGET);
export const POST = withOperator(handlePOST);
