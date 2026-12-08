import { withOperator } from '../../../../../lib/agent/auth.js';
/**
 * GET /api/pipeline/studio-runs/file?path=<path from an error or "run/file">
 * Streams one Studio-run screenshot. Only images inside the runs folder.
 */
import fs from 'fs';
import path from 'path';
import { Readable } from 'stream';
import { NextResponse } from 'next/server';
import { imageContentType, resolveStudioScreenshot } from '../../../../../lib/studio/runs.js';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function handleGET(request) {
  const value = new URL(request.url).searchParams.get('path') || '';
  const filePath = resolveStudioScreenshot(value);
  if (!filePath) {
    return NextResponse.json({ error: 'Screenshot not found. It may have been deleted, or it was saved on another machine.' }, { status: 404 });
  }
  const stream = Readable.toWeb(fs.createReadStream(filePath));
  return new Response(stream, {
    headers: {
      'Content-Type': imageContentType(filePath),
      'Content-Length': String(fs.statSync(filePath).size),
      'Cache-Control': 'no-store',
      'Content-Disposition': `inline; filename="${path.basename(filePath).replace(/"/g, '')}"`,
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

export const GET = withOperator(handleGET);
