import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

export function editorConfig(credentials = {}) {
  const endpoint = new URL(credentials.endpoint || process.env.VIDEO_EDITOR_MCP_URL || 'http://127.0.0.1:4560/mcp');
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error('Video editor MCP URL must be HTTP(S), without embedded credentials, query or fragment.');
  }
  const token = credentials.apiKey || process.env.VIDEO_EDITOR_MCP_TOKEN || '';
  return { endpoint, headers: token ? { Authorization: `Bearer ${token}` } : {}, token };
}

export function redactEditorError(error, token) {
  return token ? String(error?.message || error).split(token).join('[redacted]') : String(error?.message || error);
}

/**
 * Errors that mean "the editor did not answer in time or the connection
 * dropped" rather than "the editor refused the request". A cold start, a busy
 * host or a restart produces these; trying again later usually works.
 * MCP -32001 is the SDK's RequestTimeout (seen 2026-11-28, job claimed at
 * 20:00:01, editor step failed at 20:00:30 while connecting).
 */
export function isTransientEditorError(error) {
  if (!error) return false;
  if (error.transient === true) return true;
  // StreamableHTTPError carries the HTTP status as its code (editor restarting behind a proxy).
  if ([502, 503, 504].includes(error.code) || error.code === -32001 || error.code === 'ECONNREFUSED' || error.code === 'ECONNRESET' || error.code === 'ETIMEDOUT') return true;
  const text = `${error.message || error} ${error.cause?.code || ''} ${error.cause?.message || ''}`;
  return /-32001|Request timed out|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|EAI_AGAIN|socket hang up|fetch failed|other side closed|UND_ERR|HTTP (502|503|504)\b|Error POSTing to endpoint \(HTTP (502|503|504)\)/i.test(text);
}

// Tools that only read. A timed-out read can be repeated safely; a timed-out
// create/autopilot/render cannot (the checkpoint's `pending` guard covers those).
export const READ_ONLY_TOOLS = new Set([
  'get_status', 'get_project', 'get_job', 'get_transcript', 'get_transcript_library', 'list_overlay_profiles',
]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function retryPlan(credentials = {}) {
  const number = (value, fallback) => (Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : fallback);
  return {
    connectAttempts: Math.max(1, Math.round(number(credentials.connectAttempts, 4))),
    connectTimeoutMs: number(credentials.connectTimeoutMs, 30000),
    callAttempts: Math.max(1, Math.round(number(credentials.callAttempts, 3))),
    callTimeoutMs: number(credentials.callTimeoutMs, 60000) || 60000,
    // 2 s, 5 s, 15 s between tries; tests pass retryDelayMs: 0.
    delays: credentials.retryDelayMs !== undefined ? [number(credentials.retryDelayMs, 0)] : [2000, 5000, 15000],
  };
}

async function connectWithRetry(config, plan, log) {
  let lastError;
  for (let attempt = 1; attempt <= plan.connectAttempts; attempt += 1) {
    const client = new Client({ name: 'bilibili-uploader', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(config.endpoint, { requestInit: { headers: config.headers, redirect: 'error' } });
    try {
      await client.connect(transport, { timeout: plan.connectTimeoutMs });
      if (attempt > 1) log(`Video editor MCP connected on attempt ${attempt}`);
      return client;
    } catch (error) {
      lastError = error;
      await client.close().catch(() => {});
      if (!isTransientEditorError(error) || attempt === plan.connectAttempts) break;
      const wait = plan.delays[Math.min(attempt - 1, plan.delays.length - 1)];
      log(`Video editor MCP connect attempt ${attempt} failed (${redactEditorError(error, config.token)}); retrying in ${Math.round(wait / 1000)} s`);
      await sleep(wait);
    }
  }
  throw lastError;
}

export async function withEditor(credentials, action, { log = (message) => console.warn(`[videoEditor] ${message}`) } = {}) {
  const config = editorConfig(credentials);
  const plan = retryPlan(credentials);
  let client;
  try {
    client = await connectWithRetry(config, plan, log);
    const callOnce = async (name, args) => {
      const result = await client.callTool({ name, arguments: args }, undefined, { timeout: plan.callTimeoutMs });
      const content = result.content?.find((item) => item.type === 'text')?.text;
      let data;
      try { data = JSON.parse(content || '{}'); } catch { throw new Error(`Video editor ${name} returned invalid JSON.`); }
      // video-automation signals a failed call with isError. A successful
      // get_job can still carry the job's own `error` text (a failed or
      // interrupted job); that is data for the caller, not a failed call.
      const callFailed = result.isError || (data.error && typeof data.error === 'object' && !data.status);
      if (callFailed) throw new Error(data.error?.message || content || `Video editor ${name} failed.`);
      return data;
    };
    const call = async (name, args = {}) => {
      const attempts = READ_ONLY_TOOLS.has(name) ? plan.callAttempts : 1;
      for (let attempt = 1; ; attempt += 1) {
        try {
          return await callOnce(name, args);
        } catch (error) {
          if (attempt >= attempts || !isTransientEditorError(error)) throw error;
          const wait = plan.delays[Math.min(attempt - 1, plan.delays.length - 1)];
          log(`Video editor ${name} attempt ${attempt} failed (${redactEditorError(error, config.token)}); retrying in ${Math.round(wait / 1000)} s`);
          await sleep(wait);
        }
      }
    };
    return await action({ client, call, ...config });
  } catch (error) {
    // A pause for the agent, or a deferral, is not a failure: keep its code and detail intact.
    if (error?.code === 'AGENT_INPUT_REQUIRED' || error?.code === 'RELEASE_DEFERRED') throw error;
    const wrapped = new Error(redactEditorError(error, config.token));
    // Keep the classification: the processor decides whether to defer the step.
    wrapped.transient = isTransientEditorError(error);
    throw wrapped;
  } finally {
    if (client) await client.close().catch(() => {});
  }
}
