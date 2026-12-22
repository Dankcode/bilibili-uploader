import { withOperator } from '../../../../lib/agent/auth.js';
/**
 * /api/operations/video-edits — edit videos already on YouTube through the Studio page.
 * The web app only queues; the server's worker (scripts/server_worker.mjs) does the work in order.
 * GET  ?channelId=&remoteId=&batchId=                  → { published[], edits[], server, reports[] }
 * GET  ?view=status                                    → { server, reports[] }  (cheap; polled by the console)
 * POST { action: 'queue', remoteId, description, accountId?, checkOnly?, acceptTitle? } → { edit, batch }
 * POST { action: 'queue-batch', items: [{ remoteId, description, ... }] }            → { batch, edits[] }
 * POST { action: 'cancel', id }                        → { edit }
 * POST { action: 'seen', batchId }                     → { batch }  (hide a finished report)
 * POST { action: 'check-channel', accountId }          → { server }  (which channel a Studio account is on)
 */
import { NextResponse } from 'next/server';
import { cancelEdit, checkStudioChannel, listEdits, listPublishedVideos, markReportSeen, queueDescriptionEdit, queueDescriptionEdits, serverState, unseenReports } from '../../../../lib/studio/edits.js';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function handleGET(request) {
  const params = new URL(request.url).searchParams;
  const status = { server: serverState(), reports: unseenReports() };
  if (params.get('view') === 'status') return NextResponse.json(status, { headers: { 'Cache-Control': 'no-store' } });
  return NextResponse.json({
    published: listPublishedVideos({ channelId: params.get('channelId') || '' }),
    edits: listEdits({ remoteId: params.get('remoteId') || '', batchId: params.get('batchId') || '' }),
    ...status,
  }, { headers: { 'Cache-Control': 'no-store' } });
}

async function handlePOST(request) {
  let body = {};
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Send JSON' }, { status: 400 }); }
  try {
    if (body.action === 'queue') { const { batch, ...edit } = queueDescriptionEdit(body, 'operator'); return NextResponse.json({ edit, batch }, { status: 202 }); }
    if (body.action === 'queue-batch') return NextResponse.json(queueDescriptionEdits(body.items, 'operator'), { status: 202 });
    if (body.action === 'cancel') return NextResponse.json({ edit: cancelEdit(body.id) });
    if (body.action === 'seen') return NextResponse.json({ batch: markReportSeen(body.batchId) });
    if (body.action === 'check-channel') return NextResponse.json({ server: checkStudioChannel(String(body.accountId || '')) }, { status: 202 });
    return NextResponse.json({ error: 'Unknown action. Valid actions: queue|queue-batch|cancel|seen|check-channel' }, { status: 400 });
  } catch (error) {
    return NextResponse.json({ error: error.message, code: error.code, problems: error.problems }, { status: error.status || 500 });
  }
}

export const GET = withOperator(handleGET);
export const POST = withOperator(handlePOST);
