import { withOperator } from '../../../../lib/agent/auth.js';
/**
 * /api/pipeline/studio-runs — screenshots saved by the YouTube Studio screen uploader.
 * GET                                          → { root, runs[], totalBytes, totalFiles, uploading }
 * DELETE { runs?: [name], files?: ["run/file"], olderThanDays?: n } → { deleted, skipped, ...listing }
 */
import { NextResponse } from 'next/server';
import { deleteStudioEntries, listStudioRuns } from '../../../../lib/studio/runs.js';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function handleGET() {
  try {
    return NextResponse.json(listStudioRuns(), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return NextResponse.json({ error: `Could not read the Studio runs folder: ${error.message}` }, { status: 500 });
  }
}

async function handleDELETE(request) {
  let body = {};
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Send JSON: { runs, files, olderThanDays }' }, { status: 400 }); }
  try {
    const result = deleteStudioEntries(body || {});
    return NextResponse.json({ ...result, ...listStudioRuns() });
  } catch (error) {
    return NextResponse.json({ error: `Could not delete: ${error.message}` }, { status: 500 });
  }
}

export const GET = withOperator(handleGET);
export const DELETE = withOperator(handleDELETE);
