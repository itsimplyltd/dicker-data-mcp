/**
 * Test-only helpers: an S2S v3 signer (the gateway's side of the contract, written
 * from the canonical string in src/itsl/s2s-v3.ts) and a small signed MCP client
 * for the HTTP tests. Values here are fakes.
 */
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { canonicalV3 } from '../itsl/s2s-v3.js';

// Generated per process so no secret-shaped literal lives in the repo.
export const TEST_SECRET = randomBytes(32).toString('hex');
export const FAKE_ACCOUNT = '000000';
export const FAKE_TOKEN = 'fake-token-not-real';

const sha256 = (v: string | Buffer): string => createHash('sha256').update(v).digest('hex');

export function signV3(opts: {
  secret?: string;
  aud?: string;
  method?: string;
  path?: string;
  body?: string;
  headers?: Record<string, string>;
  t?: number;
  n?: string;
}): string {
  const t = opts.t ?? Math.floor(Date.now() / 1000);
  const n = opts.n ?? randomBytes(16).toString('hex');
  const headers = Object.fromEntries(Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  const names = Object.keys(headers).sort();
  const headerHashes: Record<string, string> = {};
  for (const name of names) headerHashes[name] = sha256(Buffer.from(headers[name], 'utf8'));
  const sh = names.join(';');
  const canonical = canonicalV3({
    t,
    n,
    aud: opts.aud ?? 'dickerdata',
    method: (opts.method ?? 'POST').toUpperCase(),
    path: opts.path ?? '/mcp',
    bodySha256: sha256(Buffer.from(opts.body ?? '', 'utf8')),
    sh,
    headerHashes,
  });
  const v3 = createHmac('sha256', opts.secret ?? TEST_SECRET).update(canonical, 'utf8').digest('hex');
  return `t=${t},n=${n},sh=${sh},v3=${v3}`;
}

/** Legacy v1 header, which this server must refuse. */
export function signV1(secret = TEST_SECRET): string {
  const t = Math.floor(Date.now() / 1000);
  return `t=${t},v1=${createHmac('sha256', secret).update(`t=${t}`).digest('hex')}`;
}

export interface CallerOptions {
  creds?: { account?: string; token?: string } | null;
  tier?: string;
  user?: string;
  /** 'v3' (default), 'v1', 'none', or a literal header value. */
  sign?: 'v3' | 'v1' | 'none' | { raw: string };
  extraHeaders?: Record<string, string>;
}

/** The ITSL headers a gateway request carries, before the signature. */
export function gatewayHeaders(o: CallerOptions): Record<string, string> {
  const h: Record<string, string> = {};
  if (o.creds !== null) {
    h['x-dickerdata-account-code'] = o.creds?.account ?? FAKE_ACCOUNT;
    h['x-dickerdata-access-token'] = o.creds?.token ?? FAKE_TOKEN;
  }
  if (o.tier !== undefined) h['x-mcp-tier'] = o.tier;
  if (o.user !== undefined) h['x-mcp-user'] = encodeURIComponent(o.user);
  return { ...h, ...(o.extraHeaders ?? {}) };
}

export function postMcp(
  server: Server,
  body: unknown,
  o: CallerOptions = {},
  extra: { protocolHeaders?: Record<string, string>; path?: string } = {}
): Promise<{ status: number; contentType: string; text: string; json: any }> {
  const port = (server.address() as AddressInfo).port;
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  const proto = extra.protocolHeaders ?? {};
  // The gateway signs Mcp-Method and Mcp-Name when it forwards them.
  const signed = {
    ...gatewayHeaders(o),
    ...Object.fromEntries(Object.entries(proto).filter(([k]) => k === 'mcp-method' || k === 'mcp-name')),
  };
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...proto,
    ...signed,
  };
  const mode = o.sign ?? 'v3';
  if (mode === 'v3') headers['x-gateway-s2s'] = signV3({ body: payload, headers: signed });
  else if (mode === 'v1') headers['x-gateway-s2s'] = signV1();
  else if (mode !== 'none') headers['x-gateway-s2s'] = mode.raw;

  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { hostname: '127.0.0.1', port, method: 'POST', path: extra.path ?? '/mcp', headers: { ...headers, 'content-length': String(Buffer.byteLength(payload)) } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode ?? 0, contentType: String(res.headers['content-type'] ?? ''), text, json: parseBody(text) });
        });
      }
    );
    req.setTimeout(5000, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(payload);
  });
}

/** Plain JSON, or the last data frame of an SSE body. Undefined if neither parses. */
export function parseBody(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    const frames = text.split('\n').filter((l) => l.startsWith('data:'));
    const last = frames[frames.length - 1];
    if (!last) return undefined;
    try {
      return JSON.parse(last.slice(5).trim());
    } catch {
      return undefined;
    }
  }
}

export const MODERN_META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': { name: 'test', version: '0.0.0' },
};

/** A 2026-07-28 request: per-request envelope in params._meta, no initialize. */
export function modernRequest(method: string, params: Record<string, unknown> = {}, id = 1) {
  return { jsonrpc: '2.0', id, method, params: { ...params, _meta: MODERN_META } };
}

export const MODERN_HEADERS = { 'mcp-protocol-version': '2026-07-28' };

/** Post a 2026-07-28 request (envelope in params._meta, Mcp-Method / Mcp-Name headers). */
export function postModern(server: Server, method: string, params: Record<string, unknown> = {}, o: CallerOptions = {}) {
  const protocolHeaders: Record<string, string> = { ...MODERN_HEADERS, 'mcp-method': method };
  if (method === 'tools/call' && typeof params.name === 'string') protocolHeaders['mcp-name'] = params.name;
  return postMcp(server, modernRequest(method, params), o, { protocolHeaders });
}

/** Post a 2025-era request (no envelope). */
export function postLegacy(server: Server, method: string, params: Record<string, unknown> = {}, o: CallerOptions = {}, id = 1) {
  return postMcp(server, { jsonrpc: '2.0', id, method, params }, o);
}
