import { withOperator } from '../../../../lib/agent/auth.js';
/**
 * /api/pipeline/studio-learning — what the Studio uploader learned.
 * GET                          → { templates[], situations[], history[] }
 * GET ?template=<name>         → the learned template image
 * DELETE { template?, situation? } → forget it
 */
import fs from 'fs';
import { NextResponse } from 'next/server';
import { forgetLearning, getLearning, learnedTemplateFile } from '../../../../lib/studio/learning.js';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function handleGET(request) {
  const name = new URL(request.url).searchParams.get('template');
  if (name) {
    const file = /^[a-z][a-z0-9_]{1,63}$/.test(name) ? learnedTemplateFile(name) : '';
    if (!file) return NextResponse.json({ error: 'No learned image for that control' }, { status: 404 });
    return new Response(fs.readFileSync(file), { headers: { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' } });
  }
  return NextResponse.json(getLearning(), { headers: { 'Cache-Control': 'no-store' } });
}

async function handleDELETE(request) {
  let body = {};
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Send JSON: { template } or { situation }' }, { status: 400 }); }
  return NextResponse.json(forgetLearning({ template: String(body.template || ''), situation: String(body.situation || '') }));
}

export const GET = withOperator(handleGET);
export const DELETE = withOperator(handleDELETE);
