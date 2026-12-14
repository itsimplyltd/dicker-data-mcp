#!/usr/bin/env node
// Dual-era smoke test: proves the built HTTP entrypoint serves BOTH MCP protocol
// eras behind S2S v3 signing, in gateway mode, with fake credentials.
//
//   LEGACY leg: hand-written 2025-era JSON-RPC POSTs (initialize ->
//               notifications/initialized -> tools/list).
//   MODERN leg: @modelcontextprotocol/client v2 (2026-07-28): connect -> tools/list,
//               plus a raw server/discover.
//
// Every request carries an X-Gateway-S2S v3 signature bound to its method, path,
// body and the ITSL headers, the way the gateway signs it. Both eras must list the
// same non-empty tools, the write tool must be absent (orders are off by default),
// and unsigned / wrongly signed requests must be refused.
//
// Run from the repo root after `npm run build`:  node scripts/smoke-dual-era.mjs

import { spawn } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const serverEntry = resolve(root, 'dist/http.js');
const PORT = 38900 + Math.floor(Math.random() * 200);
const BASE = `http://127.0.0.1:${PORT}`;
const AUDIENCE = 'dickerdata';
const WRITE_TOOL = 'dickerdata_create_order';

// Throwaway secret for this run only.
const S2S_SECRET = process.env.CONDUIT_S2S_SECRET || randomBytes(32).toString('hex');

// Fake credentials: the smoke only lists tools, so nothing is sent to Dicker Data.
const ITSL_HEADERS = {
  'x-dickerdata-account-code': '000000',
  'x-dickerdata-access-token': 'fake-token-not-real',
  'x-mcp-tier': 'read',
  'x-mcp-user': 'smoke%40example.test',
};

const sha256 = (v) => createHash('sha256').update(v).digest('hex');

/** S2S v3 header over the request as it will be sent. `headers` are the lower-case names to sign. */
function s2sV3({ method, path = '/mcp', body = '', headers, secret = S2S_SECRET, aud = AUDIENCE }) {
  const t = Math.floor(Date.now() / 1000);
  const n = randomBytes(16).toString('hex');
  const names = Object.keys(headers).sort();
  const sh = names.join(';');
  const lines = ['ITSL-S2S-v3', `t=${t}`, `n=${n}`, `aud=${aud}`, `m=${method.toUpperCase()}`, `p=${path}`, `b=${sha256(Buffer.from(body, 'utf8'))}`, `sh=${sh}`];
  for (const name of names) lines.push(`${name}:${sha256(Buffer.from(headers[name], 'utf8'))}`);
  const v3 = createHmac('sha256', secret).update(lines.join('\n'), 'utf8').digest('hex');
  return `t=${t},n=${n},sh=${sh},v3=${v3}`;
}

/** Add the ITSL headers and a matching signature to a header set about to be sent. */
function signHeaders(method, body, headers) {
  const out = new Headers(headers);
  for (const [k, v] of Object.entries(ITSL_HEADERS)) out.set(k, v);
  const signed = {};
  for (const [k, v] of Object.entries(ITSL_HEADERS)) signed[k] = v;
  // The gateway signs Mcp-Method / Mcp-Name when it forwards them.
  for (const name of ['mcp-method', 'mcp-name']) {
    if (out.has(name)) signed[name] = out.get(name);
  }
  out.set('x-gateway-s2s', s2sV3({ method, body, headers: signed }));
  return out;
}

const failures = [];
function check(label, ok, detail = '') {
  console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${label}${detail ? `: ${detail}` : ''}`);
  if (!ok) failures.push(label);
}

/** Parse a Streamable HTTP body: plain JSON or a single-frame SSE stream. */
async function mcpBody(res) {
  const text = await res.text();
  if ((res.headers.get('content-type') ?? '').includes('text/event-stream')) {
    const frames = text.split('\n').filter((l) => l.startsWith('data:'));
    const last = frames[frames.length - 1];
    if (!last) throw new Error(`No data frame in SSE body: ${JSON.stringify(text)}`);
    return JSON.parse(last.slice(5).trim());
  }
  return JSON.parse(text);
}

async function post(body, extraHeaders = {}, { sign = true } = {}) {
  const payload = JSON.stringify(body);
  const base = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...extraHeaders };
  const headers = sign ? signHeaders('POST', payload, base) : new Headers(base);
  return fetch(`${BASE}/mcp`, { method: 'POST', headers, body: payload });
}

async function waitForHealth(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/health`);
      if (res.ok) return res.json();
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Server did not become healthy on ${BASE} within ${timeoutMs}ms`);
}

async function legacyLeg() {
  console.log('\nLEGACY leg (2025-era JSON-RPC handshake):');
  const initRes = await post({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'smoke-legacy', version: '0.0.0' } },
  });
  check('initialize HTTP 200', initRes.status === 200, `status=${initRes.status}`);
  const result = (await mcpBody(initRes))?.result;
  check(
    'InitializeResult has protocolVersion, serverInfo and capabilities',
    typeof result?.protocolVersion === 'string' && result?.serverInfo?.name === 'dicker-data-mcp' && typeof result?.capabilities === 'object',
    `serverInfo=${result?.serverInfo?.name}`
  );
  const notif = await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  check('notifications/initialized accepted', notif.status >= 200 && notif.status < 300, `status=${notif.status}`);
  const toolsRes = await post({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  check('tools/list HTTP 200', toolsRes.status === 200, `status=${toolsRes.status}`);
  const tools = (await mcpBody(toolsRes))?.result?.tools ?? [];
  check('tools/list returns >0 tools', tools.length > 0, `count=${tools.length}`);
  return tools;
}

async function modernLeg() {
  console.log('\nMODERN leg (@modelcontextprotocol/client v2, 2026-07-28):');
  const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client');

  const client = new Client({ name: 'smoke-modern', version: '0.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
    // The signature is bound to each request's body, so it is computed per request.
    fetch: (url, init) => {
      const method = String(init?.method ?? 'GET');
      const body = typeof init?.body === 'string' ? init.body : '';
      return fetch(url, { ...init, headers: signHeaders(method, body, init?.headers) });
    },
  });
  await client.connect(transport);
  check('client connected', true);
  const { tools } = await client.listTools();
  check('tools/list returns >0 tools', tools.length > 0, `count=${tools.length}`);
  await client.close();

  // server/discover as claude.ai opens a connection.
  const discover = await post(
    {
      jsonrpc: '2.0',
      id: 7,
      method: 'server/discover',
      params: {
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {},
          'io.modelcontextprotocol/clientInfo': { name: 'smoke-discover', version: '0.0.0' },
        },
      },
    },
    { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'server/discover' }
  );
  check('server/discover HTTP 200', discover.status === 200, `status=${discover.status}`);
  const info = (await mcpBody(discover))?.result?._meta?.['io.modelcontextprotocol/serverInfo'];
  check('server/discover names the server', info?.name === 'dicker-data-mcp', `name=${info?.name}`);
  return tools;
}

async function refusalLeg() {
  console.log('\nREFUSAL checks (S2S v3):');
  const body = { jsonrpc: '2.0', id: 9, method: 'tools/list', params: {} };
  const unsigned = await post(body, {}, { sign: false });
  check('unsigned request refused (401)', unsigned.status === 401, `status=${unsigned.status}`);

  const payload = JSON.stringify(body);
  const base = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  const wrong = new Headers(base);
  for (const [k, v] of Object.entries(ITSL_HEADERS)) wrong.set(k, v);
  wrong.set('x-gateway-s2s', s2sV3({ method: 'POST', body: payload, headers: ITSL_HEADERS, secret: randomBytes(32).toString('hex') }));
  const badSig = await fetch(`${BASE}/mcp`, { method: 'POST', headers: wrong, body: payload });
  check('wrong-secret signature refused (401)', badSig.status === 401, `status=${badSig.status}`);

  const t = Math.floor(Date.now() / 1000);
  const v1 = new Headers(base);
  for (const [k, v] of Object.entries(ITSL_HEADERS)) v1.set(k, v);
  v1.set('x-gateway-s2s', `t=${t},v1=${createHmac('sha256', S2S_SECRET).update(`t=${t}`).digest('hex')}`);
  const legacy = await fetch(`${BASE}/mcp`, { method: 'POST', headers: v1, body: payload });
  check('legacy v1 signature refused (401)', legacy.status === 401, `status=${legacy.status}`);
}

async function main() {
  if (!existsSync(serverEntry)) {
    console.error(`Missing ${serverEntry}: run 'npm run build' first.`);
    process.exit(1);
  }

  console.log(`Starting HTTP server on ${BASE} (gateway mode, fake credentials)...`);
  const env = { ...process.env };
  delete env.DICKER_ENABLE_ORDERS;
  delete env.DICKERDATA_ACCOUNT_CODE;
  delete env.DICKERDATA_ACCESS_TOKEN;
  const child = spawn(process.execPath, [serverEntry], {
    cwd: root,
    env: {
      ...env,
      MCP_TRANSPORT: 'http',
      AUTH_MODE: 'gateway',
      MCP_HTTP_PORT: String(PORT),
      MCP_HTTP_HOST: '127.0.0.1',
      CONDUIT_S2S_SECRET: S2S_SECRET,
      LOG_LEVEL: 'error',
    },
    stdio: ['ignore', 'inherit', 'inherit'],
  });

  try {
    const health = await waitForHealth();
    check('health probe ok', health?.status === 'ok');

    const legacyTools = await legacyLeg();
    const modernTools = await modernLeg();

    console.log('\nCross-era comparison:');
    check('both eras serve the same tool count', legacyTools.length === modernTools.length, `legacy=${legacyTools.length} modern=${modernTools.length}`);
    const a = new Set(legacyTools.map((t) => t.name));
    const b = new Set(modernTools.map((t) => t.name));
    const drift = [...a].filter((n) => !b.has(n)).concat([...b].filter((n) => !a.has(n)));
    check('both eras serve the same tool names', drift.length === 0, drift.join(', ') || 'no drift');
    check('write tool is not listed by default', !a.has(WRITE_TOOL) && !b.has(WRITE_TOOL));

    await refusalLeg();
  } catch (error) {
    check('smoke run completed without exception', false, String(error));
  } finally {
    child.kill('SIGTERM');
  }

  if (failures.length > 0) {
    console.error(`\nSMOKE FAILED: ${failures.length} check(s) failed: ${failures.join('; ')}`);
    process.exit(1);
  }
  console.log('\nSMOKE PASSED: both protocol eras served behind S2S v3.');
  process.exit(0);
}

main().catch((error) => {
  console.error('Smoke script crashed:', error);
  process.exit(1);
});
