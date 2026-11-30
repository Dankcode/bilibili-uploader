import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import ffmpegPath from 'ffmpeg-static';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { editorConfig } from '../src/lib/videoEditor/client.js';
import { process as editVideo, testConnection } from '../src/lib/pipeline/processors/videoEditor.js';

async function fixture(t, overrides = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'video-editor-mcp-'));
  const input = path.join(directory, 'source.mp4');
  fs.writeFileSync(input, 'source-video');
  const calls = [];
  const requests = [];
  const state = { failDownload: false, renderedPath: 'renders/final.mp4', jobStatus: 'done', providers: { llm: true }, ...overrides };
  const tools = ['get_status', 'create_project', 'get_project', 'autopilot', 'render', 'get_job', 'cancel_job', 'get_transcript'];
  const server = http.createServer(async (request, response) => {
    requests.push({ url: request.url, authorization: request.headers.authorization });
    if (request.headers.authorization !== 'Bearer test-secret') { response.writeHead(401).end(); return; }
    if (request.url.startsWith('/mcp') && state.hangMcp) return; // never answers: the client times out (MCP -32001)
    if (request.url.startsWith('/mcp') && state.dropConnects > 0) { state.dropConnects -= 1; response.writeHead(503).end(); return; }
    if (request.url.startsWith('/mcp') && request.method === 'POST') {
      let body = ''; for await (const chunk of request) body += chunk;
      const mcp = new Server({ name: 'video-automation-fixture', version: '1.0.0' }, { capabilities: { tools: {} } });
      mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: tools.filter((name) => name !== state.missingTool).map((name) => ({ name, inputSchema: { type: 'object' } })) }));
      mcp.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
        calls.push(params);
        if (state.hangTool === params.name) await new Promise(() => {});
        let data;
        switch (params.name) {
          case 'get_status': data = { ffmpeg: { ready: true }, providers: state.providers, capabilities: state.capabilities || {} }; break;
          case 'update_settings': data = { id: 'prj_abcdefghij' }; break;
          case 'list_overlay_profiles': data = { profiles: state.profiles || [] }; break;
          case 'reconstruct_overlay': data = { job: { id: 'job_overlay' } }; break;
          case 'transcribe': data = { job: { id: 'job_speech' } }; break;
          case 'translate': data = { job: { id: 'job_translate' } }; break;
          case 'translate_screen_text': data = { job: { id: 'job_screen' } }; break;
          case 'request_translation': data = state.translationRequest || { requestId: null, cues: 0 }; break;
          case 'apply_translation': data = { requestId: params.arguments.requestId, applied: { speech: 1, screen: 1 }, missing: [], unknown: [], stale: [] }; break;
          case 'export_captions': data = state.captions || { cues: 0, path: null }; break;
          case 'get_transcript_library': data = state.library || { found: false }; break;
          case 'apply_transcript_library': data = { reference: params.arguments.reference, speechCues: 3, screenLines: 2, untranslated: 0, notes: [] }; break;
          case 'save_transcript_library': data = { reference: params.arguments.reference, dir: '/data/transcripts/' + params.arguments.reference, files: ['transcript.json'] }; break;
          case 'create_project': data = { id: 'prj_abcdefghij' }; break;
          case 'autopilot': data = { job: { id: 'job_localize' } }; break;
          case 'render': data = { job: { id: 'job_render' } }; break;
          case 'cancel_job': data = { ok: true }; break;
          case 'get_job': data = { id: params.arguments.jobId, status: state.jobStatusFor ? state.jobStatusFor(params.arguments.jobId) : state.jobStatus, progress: .5, error: state.jobError,
            result: params.arguments.jobId === 'job_render' ? { id: 'exp_final', path: state.renderedPath, summary: { audio: 'copied', regions: 1, subtitleEvents: 0, screenTextEvents: 3 } }
              : state.results?.[params.arguments.jobId] || { provider: 'llm' } }; break;
          case 'get_transcript': data = params.arguments.offset ? { total: 2, cues: [{ sourceText: '第二', translatedText: 'Second' }] }
            : { total: 2, cues: [{ sourceText: '第一', translatedText: 'First' }] }; break;
          default: data = {};
        }
        if (state.toolError === params.name) return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: { message: 'Bad test-secret' } }) }] };
        return { content: [{ type: 'text', text: JSON.stringify(data) }] };
      });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      response.on('close', () => { transport.close(); mcp.close(); });
      await mcp.connect(transport);
      await transport.handleRequest(request, response, JSON.parse(body));
    } else if (request.url.startsWith('/api/v1/projects/prj_abcdefghij/media') && request.method === 'PUT') {
      const chunks = []; for await (const chunk of request) chunks.push(chunk);
      state.upload = Buffer.concat(chunks);
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ file: { id: 'file_import' } }));
    } else if (request.url === '/api/v1/projects/prj_abcdefghij/files/renders/final.mp4') {
      response.writeHead(state.failDownload ? 503 : 200, { 'Content-Type': 'video/mp4' });
      response.end(state.media || 'finished-video');
    } else if (state.files?.[request.url]) {
      response.writeHead(200, { 'Content-Type': 'application/x-subrip' });
      response.end(state.files[request.url]);
    } else response.writeHead(405).end();
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const credentials = { endpoint: `http://127.0.0.1:${server.address().port}/mcp`, apiKey: 'test-secret' };
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); fs.rmSync(directory, { recursive: true, force: true }); });
  return { input, directory, credentials, state, calls, requests };
}

test('editor URLs reject embedded credentials, non-HTTP schemes and query strings', () => {
  for (const endpoint of ['file:///tmp/editor', 'http://user:secret@localhost/mcp', 'http://localhost/mcp?token=secret']) {
    assert.throws(() => editorConfig({ endpoint }), /HTTP\(S\)/);
  }
});

test('connection test checks the real MCP tools and server-side FFmpeg', async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await testConnection(f.credentials), { ok: true });
  f.state.missingTool = 'render';
  assert.match((await testConnection(f.credentials)).error, /missing: render/);
});

test('localization streams source, polls MCP jobs, downloads video and pages transcript for metadata', async (t) => {
  const f = await fixture(t);
  const progress = [];
  const result = await editVideo(f.input, {}, (percent) => progress.push(percent), f.credentials);
  assert.equal(fs.readFileSync(result.outputPath, 'utf8'), 'finished-video');
  assert.equal(f.state.upload.toString(), 'source-video');
  assert.equal(result.artifacts.editorProjectId, 'prj_abcdefghij');
  assert.equal(result.artifacts.transcriptSource, '第一\n第二');
  assert.equal(result.artifacts.transcriptEn, 'First\nSecond');
  assert.equal(progress.at(-1), 100);
  assert.deepEqual(f.calls.filter((call) => ['create_project', 'autopilot', 'render'].includes(call.name)).map((call) => call.name), ['create_project', 'autopilot', 'render']);
  assert.ok(f.requests.every((request) => request.authorization === 'Bearer test-secret'));
  assert.ok(!fs.readFileSync(`${f.input}.video-editor.json`, 'utf8').includes('test-secret'));
});

test('render mode works without localization providers', async (t) => {
  const f = await fixture(t, { providers: {} });
  await editVideo(f.input, { mode: 'render', direction: 'en-to-zh' }, undefined, f.credentials);
  assert.equal(f.calls.some((call) => call.name === 'autopilot'), false);
  assert.equal(f.calls.find((call) => call.name === 'create_project').arguments.mode, 'en-to-zh');
});

test('automatic localization fails before importing when no translation provider exists', async (t) => {
  const f = await fixture(t, { providers: {} });
  await assert.rejects(editVideo(f.input, {}, undefined, f.credentials), /Configure a translation\/vision provider/);
  assert.equal(f.calls.some((call) => call.name === 'create_project'), false);
});

test('retry after download failure reuses the project, import and editor jobs', async (t) => {
  const f = await fixture(t, { failDownload: true });
  await assert.rejects(editVideo(f.input, {}, undefined, f.credentials), /download failed/);
  f.state.failDownload = false;
  await editVideo(f.input, {}, undefined, f.credentials);
  for (const name of ['create_project', 'autopilot', 'render']) assert.equal(f.calls.filter((call) => call.name === name).length, 1, name);
  assert.equal(f.requests.filter((request) => request.url.includes('/media?')).length, 1);
});

test('failed editor jobs stop the upload flow and expose the editor error', async (t) => {
  const f = await fixture(t, { jobStatus: 'failed', jobError: { message: 'Translation unavailable' } });
  await assert.rejects(editVideo(f.input, {}, undefined, f.credentials), /Translation unavailable/);
  assert.equal(f.calls.some((call) => call.name === 'render'), false);
  assert.equal(fs.existsSync(path.join(f.directory, 'source.edited.mp4')), false);
});

test('unknown submission outcomes block blind duplicate creation and redact credentials', async (t) => {
  const f = await fixture(t, { toolError: 'create_project' });
  await assert.rejects(editVideo(f.input, {}, undefined, f.credentials), /Bad \[redacted\]/);
  f.state.toolError = '';
  await assert.rejects(editVideo(f.input, {}, undefined, f.credentials), /unknown outcome/);
  assert.equal(f.calls.filter((call) => call.name === 'create_project').length, 1);
});

test('changed input or options requires a new job instead of reusing a stale render', async (t) => {
  const f = await fixture(t);
  await editVideo(f.input, {}, undefined, f.credentials);
  await assert.rejects(editVideo(f.input, { quality: 'draft' }, undefined, f.credentials), /settings or input changed/);
});

test('separate jobs for the same library source keep independent checkpoints and output', async (t) => {
  const f = await fixture(t);
  const firstDir = path.join(f.directory, 'job-1');
  const secondDir = path.join(f.directory, 'job-2');
  const first = await editVideo(f.input, {}, undefined, f.credentials, {}, { workDir: firstDir });
  const second = await editVideo(f.input, { mode: 'render' }, undefined, f.credentials, {}, { workDir: secondDir });
  assert.notEqual(first.outputPath, second.outputPath);
  assert.ok(fs.existsSync(path.join(firstDir, 'video-editor.json')));
  assert.ok(fs.existsSync(path.join(secondDir, 'video-editor.json')));
  assert.equal(fs.readFileSync(f.input, 'utf8'), 'source-video');
});

test('removed local processors are rejected with migration instructions', async () => {
  const { validateProcessorChain } = await import('../src/lib/pipeline/registry.js');
  for (const id of ['sceneCut', 'voiceover', 'faceFusion', 'videoContext', 'ocrContext', 'aiEditor']) {
    const validation = validateProcessorChain([id]);
    assert.equal(validation.ok, false);
    assert.match(validation.errors.join(' '), /moved to videoEditor/);
  }
  assert.equal(validateProcessorChain(['videoEditor', 'metadata']).ok, true);
});

test('remote output paths cannot escape the editor render directory', async (t) => {
  const f = await fixture(t, { renderedPath: 'renders/../../secrets.json' });
  await assert.rejects(editVideo(f.input, {}, undefined, f.credentials), /invalid render path/);
  assert.equal(f.requests.some((request) => request.url.includes('/files/')), false);
});

test('canceling a running uploader step cancels its remote editor job', async (t) => {
  const f = await fixture(t, { jobStatus: 'running' });
  await assert.rejects(editVideo(f.input, {}, (_percent, note) => { if (note.startsWith('Video editor:')) throw new Error('Job canceled'); }, f.credentials), /Job canceled/);
  assert.ok(f.calls.some((call) => call.name === 'cancel_job' && call.arguments.jobId === 'job_localize'));
});

test('the uploader worker validates and records the returned video as its publishing asset', async (t) => {
  const f = await fixture(t);
  execFileSync(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=64x64:r=10', '-t', '0.3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', f.input]);
  f.state.media = fs.readFileSync(f.input);
  const { saveConnection } = await import('../src/lib/pipeline/connections.js');
  const { createJob, runNextQueuedJob, listJobs } = await import('../src/lib/pipeline/pipeline.js');
  const previousWork = process.env.VIDEO_WORK_DIR;
  process.env.VIDEO_WORK_DIR = f.directory;
  t.after(() => { if (previousWork === undefined) delete process.env.VIDEO_WORK_DIR; else process.env.VIDEO_WORK_DIR = previousWork; });
  saveConnection('videoEditor', { endpoint: f.credentials.endpoint });
  const previousToken = process.env.VIDEO_EDITOR_MCP_TOKEN;
  process.env.VIDEO_EDITOR_MCP_TOKEN = f.credentials.apiKey;
  t.after(() => { if (previousToken === undefined) delete process.env.VIDEO_EDITOR_MCP_TOKEN; else process.env.VIDEO_EDITOR_MCP_TOKEN = previousToken; });
  const job = createJob({ sourceId: 'localFile', sourceInput: f.input, processorIds: ['videoEditor'], uploaderId: '', options: { videoEditor: { mode: 'render' } } });
  await runNextQueuedJob();
  const finished = listJobs().find((item) => item.id === job.id);
  assert.equal(finished.status, 'done', finished.error);
  assert.ok(finished.assets.some((asset) => asset.kind === 'videoEditor' && asset.meta.validation.output.width === 64));
  assert.ok(fs.existsSync(path.join(f.directory, String(job.id), 'video-editor.json')));
});

const cleanState = () => ({
  providers: { codex: true },
  capabilities: { overlayReconstruction: true, speech: true, screenTextOverlays: true },
  profiles: [{ id: 'prisma-watermark' }],
  results: {
    job_overlay: { motion: 'stationary', regions: [{ id: 'reg_1' }], samples: 55, counts: { present: 55 }, reviewTimesMs: [], maskScaled: false, method: 'removelogo', maskProvenance: { method: 'SAM3_Detect' } },
    job_speech: { cues: 0, speech: { segments: 7, kept: 0, reliable: false, dropped: { noSpeech: 5, hallucination: 2 } }, notes: ['no speech'] },
    job_screen: { intervalMs: 1000, samples: 540, tracks: 4, translated: 3, untranslated: 1, uncertain: 2, excluded: 540, reviewed: false, coverageNote: 'one frame per second' },
  },
});

test('clean mode removes the watermark, skips translation when no speech is reliable, translates on-screen text and reports each part', async (t) => {
  const f = await fixture(t, cleanState());
  const progress = [];
  const result = await editVideo(f.input, { mode: 'clean', overlayProfile: 'prisma-watermark', glossary: [{ source: '蝶', target: 'Vlinder' }], context: 'Delta Force', translator: 'model', captions: 'burn' },
    (percent, note) => progress.push([percent, note]), f.credentials, { title: 'Vlinder' }, { workDir: f.directory });
  const tools = f.calls.map((call) => call.name).filter((name) => !['get_job', 'get_transcript'].includes(name));
  assert.deepEqual(tools, ['get_status', 'list_overlay_profiles', 'create_project', 'update_settings', 'reconstruct_overlay', 'transcribe', 'translate_screen_text', 'render']);
  const settings = f.calls.find((call) => call.name === 'update_settings').arguments;
  assert.deepEqual(settings.glossary, [{ source: '蝶', target: 'Vlinder' }]);
  assert.equal(settings.subtitles.layout, 'target');
  assert.equal(f.calls.find((call) => call.name === 'transcribe').arguments.allowNoSpeech, true);
  assert.equal(f.calls.find((call) => call.name === 'reconstruct_overlay').arguments.profile, 'prisma-watermark');
  assert.ok(progress.some(([, note]) => /^Removing watermark:/.test(note)) && progress.some(([, note]) => /^Translating on-screen text:/.test(note)));
  assert.match(result.metrics.watermark, /stationary; 1 region; found in 55\/55/);
  assert.match(result.metrics.speech, /no reliable speech \(7 Whisper segment/);
  assert.match(result.metrics.onScreenText, /4 line\(s\).*3 translated, 1 untranslated, 2 uncertain; not reviewed/);
  assert.equal(result.artifacts.editorReport.overlay.maskSource, 'SAM3_Detect');
  assert.equal(fs.readFileSync(result.outputPath, 'utf8'), 'finished-video');
});

test('clean mode translates speech only when Whisper kept reliable lines', async (t) => {
  const state = cleanState();
  state.results.job_speech = { cues: 3, speech: { segments: 4, kept: 3, reliable: true } };
  state.results.job_translate = { cues: 3 };
  const f = await fixture(t, state);
  const result = await editVideo(f.input, { mode: 'clean', overlayProfile: 'prisma-watermark', translator: 'model', captions: 'burn' }, () => {}, f.credentials, {}, { workDir: f.directory });
  assert.deepEqual(f.calls.find((call) => call.name === 'translate').arguments, { projectId: 'prj_abcdefghij', scope: 'transcript' });
  assert.match(result.metrics.speech, /3 reliable line\(s\), 3 translated/);
});

test('clean mode stops before sending media when the editor lacks a capability or the overlay profile', async (t) => {
  const state = cleanState();
  state.capabilities.screenTextOverlays = false;
  const f = await fixture(t, state);
  await assert.rejects(editVideo(f.input, { mode: 'clean', overlayProfile: 'prisma-watermark', translator: 'model', captions: 'burn' }, () => {}, f.credentials, {}, { workDir: f.directory }), /missing on-screen text reading/);
  const g = await fixture(t, cleanState());
  await assert.rejects(editVideo(f.input, { mode: 'clean', overlayProfile: 'prisma-watermark' }, () => {}, f.credentials, {}, { workDir: f.directory }), /missing .*agent translation/);
  await assert.rejects(editVideo(g.input, { mode: 'clean', overlayProfile: 'another-channel', translator: 'model' }, () => {}, g.credentials, {}, { workDir: g.directory }), /no overlay profile "another-channel"/);
  assert.equal(f.state.upload, undefined);
  assert.equal(g.state.upload, undefined);
});

test('a failed editor stage is resubmitted on retry while finished stages are reused', async (t) => {
  const state = cleanState();
  const f = await fixture(t, state);
  let failSpeech = true;
  const original = f.state.results.job_speech;
  Object.defineProperty(f.state.results, 'job_speech', { get: () => (failSpeech ? undefined : original), configurable: true });
  f.state.jobStatusFor = (id) => (id === 'job_speech' && failSpeech ? 'failed' : 'done');
  await assert.rejects(editVideo(f.input, { mode: 'clean', overlayProfile: 'prisma-watermark', translator: 'model', captions: 'burn' }, () => {}, f.credentials, {}, { workDir: f.directory }), /job_speech: failed/);
  failSpeech = false;
  await editVideo(f.input, { mode: 'clean', overlayProfile: 'prisma-watermark', translator: 'model', captions: 'burn' }, () => {}, f.credentials, {}, { workDir: f.directory });
  const count = (name) => f.calls.filter((call) => call.name === name).length;
  assert.equal(count('reconstruct_overlay'), 1);
  assert.equal(count('transcribe'), 2);
  assert.equal(count('create_project'), 1);
});

test('agent translator: one subtitle file out, the job pauses, one file back, captions not burned', async (t) => {
  const state = cleanState();
  state.capabilities.agentTranslation = true;
  state.providers = {};
  state.results.job_speech = { cues: 1, speech: { segments: 1, kept: 1, reliable: true } };
  const srt = '1\n00:00:00,000 --> 00:00:02,000\n晚上好\n\n2\n00:00:03,000 --> 00:00:04,000\n今晚的主题\n';
  state.translationRequest = { requestId: 'tr_0123456789ab', cues: 2, speech: 1, screen: 1, srt, instructions: 'Translate this Chinese subtitle file into English.', kinds: [{ n: 1, kind: 'speech' }, { n: 2, kind: 'screen' }] };
  state.captions = { cues: 1, language: 'en-US', format: 'srt', path: 'renders/captions/source.en-US.srt', sha256: 'abc' };
  state.files = { '/api/v1/projects/prj_abcdefghij/files/renders/captions/source.en-US.srt': '1\n00:00:00,000 --> 00:00:02,000\nGood evening\n' };
  const f = await fixture(t, state);
  const options = { mode: 'clean', overlayProfile: 'prisma-watermark' };
  const meta = { bvid: 'BV1sN4A6DEoX', title: 'source' };
  const paused = await editVideo(f.input, options, () => {}, f.credentials, meta, { workDir: f.directory }).then(() => null, (error) => error);
  assert.equal(paused?.code, 'AGENT_INPUT_REQUIRED');
  assert.equal(paused.kind, 'translation');
  assert.equal(paused.detail.cues, 2);
  assert.equal(fs.readFileSync(path.join(f.directory, 'translation-request.srt'), 'utf8'), srt);
  assert.equal(f.calls.find((call) => call.name === 'translate_screen_text').arguments.translate, false);
  assert.ok(!f.calls.some((call) => ['translate', 'render'].includes(call.name)), 'nothing is translated server-side or rendered before the agent answers');
  assert.deepEqual(f.calls.find((call) => call.name === 'get_transcript_library').arguments, { reference: 'BV1sN4A6DEoX' });

  fs.writeFileSync(path.join(f.directory, 'translation-response.srt'), srt.replace('晚上好', 'Good evening').replace('今晚的主题', "Tonight's theme"));
  const result = await editVideo(f.input, options, () => {}, f.credentials, meta, { workDir: f.directory });
  const count = (name) => f.calls.filter((call) => call.name === name).length;
  assert.equal(count('transcribe'), 1, 'finished stages are not redone after the pause');
  assert.equal(count('request_translation'), 1);
  assert.deepEqual(f.calls.find((call) => call.name === 'apply_translation').arguments.requestId, 'tr_0123456789ab');
  assert.match(f.calls.find((call) => call.name === 'apply_translation').arguments.srt, /Good evening/);
  assert.deepEqual(f.calls.find((call) => call.name === 'render').arguments.layers, { subtitles: false });
  const captions = result.artifactFiles.find((file) => file.kind === 'captions');
  assert.equal(fs.readFileSync(captions.path, 'utf8'), '1\n00:00:00,000 --> 00:00:02,000\nGood evening\n');
  assert.equal(result.artifacts.captionsLanguage, 'en-US');
  assert.deepEqual(f.calls.find((call) => call.name === 'save_transcript_library').arguments, { projectId: 'prj_abcdefghij', reference: 'BV1sN4A6DEoX' });
  assert.match(result.metrics.translation, /agent translated 2 line\(s\) from one subtitle file/);
});

test('a saved transcript for the same source is reused instead of transcribing and translating again', async (t) => {
  const state = cleanState();
  state.capabilities.agentTranslation = true;
  state.library = { found: true, reference: 'BV1sN4A6DEoX', speechCues: 3, screenLines: 2 };
  const f = await fixture(t, state);
  const result = await editVideo(f.input, { mode: 'clean', overlayProfile: 'prisma-watermark' }, () => {}, f.credentials, { sourceUrl: 'https://www.bilibili.com/video/BV1sN4A6DEoX' }, { workDir: f.directory });
  const names = f.calls.map((call) => call.name);
  assert.ok(names.includes('apply_transcript_library'));
  assert.ok(!names.includes('transcribe') && !names.includes('translate_screen_text'));
  assert.equal(result.metrics.transcript, 'reused saved transcript BV1sN4A6DEoX');
});

test('the worker parks a job in review:translation, the agent answers once, and the job finishes with a caption asset', async (t) => {
  const state = cleanState();
  state.capabilities.agentTranslation = true;
  state.providers = {};
  const srt = '1\n00:00:00,000 --> 00:00:00,200\n晚上好\n';
  state.translationRequest = { requestId: 'tr_0123456789ab', cues: 1, speech: 1, screen: 0, srt, instructions: 'Translate.', kinds: [{ n: 1, kind: 'speech' }] };
  state.captions = { cues: 1, language: 'en-US', format: 'srt', path: 'renders/captions/c.en-US.srt' };
  state.files = { '/api/v1/projects/prj_abcdefghij/files/renders/captions/c.en-US.srt': '1\n00:00:00,000 --> 00:00:00,200\nGood evening\n' };
  const f = await fixture(t, state);
  execFileSync(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=64x64:r=10', '-t', '0.3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', f.input]);
  f.state.media = fs.readFileSync(f.input);
  const { saveConnection } = await import('../src/lib/pipeline/connections.js');
  const pipeline = await import('../src/lib/pipeline/pipeline.js');
  const previousWork = process.env.VIDEO_WORK_DIR;
  process.env.VIDEO_WORK_DIR = f.directory;
  t.after(() => { if (previousWork === undefined) delete process.env.VIDEO_WORK_DIR; else process.env.VIDEO_WORK_DIR = previousWork; });
  saveConnection('videoEditor', { endpoint: f.credentials.endpoint });
  const previousToken = process.env.VIDEO_EDITOR_MCP_TOKEN;
  process.env.VIDEO_EDITOR_MCP_TOKEN = f.credentials.apiKey;
  t.after(() => { if (previousToken === undefined) delete process.env.VIDEO_EDITOR_MCP_TOKEN; else process.env.VIDEO_EDITOR_MCP_TOKEN = previousToken; });
  const job = pipeline.createJob({ sourceId: 'localFile', sourceInput: f.input, processorIds: ['videoEditor'], uploaderId: '', options: { videoEditor: { mode: 'clean', overlayProfile: 'prisma-watermark' } } });
  await pipeline.runNextQueuedJob();
  let current = pipeline.listJobs().find((item) => item.id === job.id);
  assert.equal(current.status, 'review');
  assert.equal(current.currentStep, 'review:translation');
  const waiting = pipeline.listAgentRequests({ includeBody: true }).find((item) => item.jobId === job.id);
  assert.equal(waiting.srt, srt);
  assert.equal(waiting.cues, 1);
  assert.throws(() => pipeline.submitAgentTranslation(job.id, 'no timings here'), /translated subtitle file/);
  pipeline.submitAgentTranslation(job.id, srt.replace('晚上好', 'Good evening'), 'agent:test');
  await pipeline.runNextQueuedJob();
  current = pipeline.listJobs().find((item) => item.id === job.id);
  assert.equal(current.status, 'done', current.error);
  assert.match(f.calls.find((call) => call.name === 'apply_translation').arguments.srt, /Good evening/);
  assert.ok(current.assets.some((asset) => asset.kind === 'captions'), 'captions asset recorded');
  assert.equal(f.calls.filter((call) => call.name === 'transcribe').length, 1);
});

// Failsafe for the 2026-11-28 failure: "MCP -32001: Request timed out" while connecting.
const quick = (credentials, extra = {}) => ({ ...credentials, retryDelayMs: 0, connectTimeoutMs: 200, connectAttempts: 2, ...extra });

test('a brief editor outage while connecting is retried in place and the step completes', async (t) => {
  const f = await fixture(t, { dropConnects: 2 });
  const result = await editVideo(f.input, {}, undefined, quick(f.credentials, { connectAttempts: 4 }));
  assert.equal(fs.readFileSync(result.outputPath, 'utf8'), 'finished-video');
});

test('an editor that stays unreachable defers the step instead of failing it, then resumes', async (t) => {
  const { DEFERRED_CODE } = await import('../src/lib/release/governor.js');
  const f = await fixture(t, { hangMcp: true });
  const before = Date.now();
  const error = await editVideo(f.input, {}, undefined, quick(f.credentials)).catch((caught) => caught);
  assert.equal(error.code, DEFERRED_CODE);
  assert.match(error.reason, /-32001|Request timed out/);
  assert.match(error.reason, /automatic retry 1\/5 in 5 min/);
  const wait = new Date(error.nextEligibleAt).getTime() - before;
  assert.ok(wait >= 5 * 60 * 1000 - 1000 && wait <= 5 * 60 * 1000 + 5000, String(wait));
  const marker = `${f.input}.video-editor-transient.json`;
  assert.equal(JSON.parse(fs.readFileSync(marker, 'utf8')).tries, 1);
  f.state.hangMcp = false;
  const result = await editVideo(f.input, {}, undefined, quick(f.credentials));
  assert.equal(fs.readFileSync(result.outputPath, 'utf8'), 'finished-video');
  assert.equal(fs.existsSync(marker), false);
});

test('after the last automatic retry the step fails with the original error', async (t) => {
  const f = await fixture(t, { hangMcp: true });
  const credentials = quick(f.credentials, { transientDeferMinutes: [1] });
  assert.equal((await editVideo(f.input, {}, undefined, credentials).catch((caught) => caught)).code, 'RELEASE_DEFERRED');
  const error = await editVideo(f.input, {}, undefined, credentials).catch((caught) => caught);
  assert.notEqual(error.code, 'RELEASE_DEFERRED');
  assert.match(error.message, /Request timed out.*gave up after 1 automatic retry/);
});

test('a timed-out submission with an unknown outcome is not retried automatically', async (t) => {
  const f = await fixture(t, { hangTool: 'create_project' });
  const error = await editVideo(f.input, {}, undefined, quick(f.credentials, { callTimeoutMs: 200 })).catch((caught) => caught);
  assert.notEqual(error.code, 'RELEASE_DEFERRED');
  assert.match(error.message, /Request timed out/);
  assert.equal(JSON.parse(fs.readFileSync(`${f.input}.video-editor.json`, 'utf8')).pending, 'project');
  assert.equal(f.calls.filter((call) => call.name === 'create_project').length, 1);
});

test('editor errors that are not outages still fail immediately', async (t) => {
  const f = await fixture(t, { jobStatus: 'failed', jobError: { message: 'Translation unavailable' } });
  const error = await editVideo(f.input, {}, undefined, quick(f.credentials)).catch((caught) => caught);
  assert.notEqual(error.code, 'RELEASE_DEFERRED');
  assert.match(error.message, /Translation unavailable/);
});
