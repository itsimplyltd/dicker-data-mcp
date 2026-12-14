/**
 * Request / tool-input limits (CVE-2026-111768 / GHSA-46jr-4wx8-v453,
 * GHSA-f897-62hf-6gxq; WYREAI-454).
 */

import { request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TEST_SECRET, gatewayHeaders, postMcp, signV3 } from './s2s-test-support.js';
import { startHttpServer } from '../http.js';
import {
  MAX_REQUEST_BODY_BYTES,
  MAX_TOOL_INPUT_ELEMENTS,
  countToolInputElements,
  toolInputTooLarge,
  toolInputTooLargeResult,
} from '../input-limits.js';

describe('countToolInputElements', () => {
  it('counts nested arrays and object keys at every depth', () => {
    expect(countToolInputElements({}, 100)).toBe(0);
    expect(countToolInputElements('x', 100)).toBe(0);
    expect(countToolInputElements({ a: 1, b: [1, 2, 3] }, 100)).toBe(5);
    expect(countToolInputElements({ a: { b: { c: [1, { d: 1 }] } } }, 100)).toBe(6);
    expect(countToolInputElements([[1, 2], [3, [4]]], 100)).toBe(7);
  });

  it('exits early once the count exceeds max', () => {
    const big = new Array(1_000_000).fill(0);
    expect(countToolInputElements(big, 10)).toBeGreaterThan(10);
    const nested = Array.from({ length: 1000 }, () => new Array(1000).fill(0));
    // Stops after the outer array; never walks the 1,000 inner arrays.
    expect(countToolInputElements(nested, 10)).toBe(1000);
    // Spec example: 1M-item array, max 10 => 11 when items are counted incrementally.
    expect(countToolInputElements(new Array(11).fill(0), 10)).toBe(11);
  });

  it('does not recurse (very deep nesting does not overflow the stack)', () => {
    let deep: unknown = [];
    for (let i = 0; i < 200_000; i++) deep = [deep];
    expect(countToolInputElements(deep, 1_000_000)).toBe(200_000);
  });

  it('allows exactly the limit and rejects one over', () => {
    expect(toolInputTooLarge(new Array(MAX_TOOL_INPUT_ELEMENTS).fill(0))).toBe(false);
    expect(toolInputTooLarge(new Array(MAX_TOOL_INPUT_ELEMENTS + 1).fill(0))).toBe(true);
    expect(toolInputTooLarge(undefined)).toBe(false);
  });

  it('builds the McpServer-compatible error result', () => {
    expect(toolInputTooLargeResult()).toEqual({
      content: [{ type: 'text', text: 'Tool input exceeds the maximum of 10000 elements' }],
      isError: true,
    });
  });
});

const servers: Server[] = [];
const CREDS = gatewayHeaders({});

/** Send a body with a valid v3 signature over exactly those bytes, optionally declaring a different length. */
function post(port: number, headers: Record<string, string>, body: string, opts: { sign?: boolean; declaredLength?: number; method?: string } = {}) {
  const signedHeaders = { ...CREDS };
  const sig = opts.sign === false ? {} : { 'x-gateway-s2s': signV3({ body, headers: signedHeaders, method: opts.method ?? 'POST' }) };
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    let responded = false;
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        method: opts.method ?? 'POST',
        path: '/mcp',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'content-length': String(opts.declaredLength ?? Buffer.byteLength(body)),
          ...signedHeaders,
          ...sig,
          ...headers,
        },
      },
      (res) => {
        responded = true;
        const chunks: Buffer[] = [];
        const done = () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', done);
        // The server closes the socket after refusing an oversized upload, so the
        // client can see a reset once it has the status line. The status is what counts.
        res.on('error', done);
        res.on('close', done);
      },
    );
    req.setTimeout(5000, () => req.destroy(new Error('timeout')));
    req.on('error', (err) => {
      if (responded) return;
      reject(err);
    });
    req.end(body);
  });
}

async function listen(): Promise<{ port: number; server: Server }> {
  const server = await startHttpServer();
  servers.push(server);
  return { port: (server.address() as AddressInfo).port, server };
}

const OVERSIZED = JSON.stringify({ pad: 'a'.repeat(MAX_REQUEST_BODY_BYTES + 1) });

describe('HTTP request limits', () => {
  beforeEach(() => {
    process.env.CONDUIT_S2S_SECRET = TEST_SECRET;
    process.env.MCP_HTTP_PORT = '0';
    process.env.MCP_HTTP_HOST = '127.0.0.1';
    process.env.AUTH_MODE = 'gateway';
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    while (servers.length) {
      const s = servers.pop()!;
      await new Promise<void>((r) => s.close(() => r()));
    }
  });

  it('returns 413 when the declared length is over the cap, before reading the body', async () => {
    const { port } = await listen();
    const res = await post(port, {}, '{}', { declaredLength: MAX_REQUEST_BODY_BYTES + 1 });
    expect(res.status).toBe(413);
    expect(JSON.parse(res.body)).toEqual({ error: 'Request body rejected' });
  });

  it('still returns 401, not 413, when the S2S header is missing', async () => {
    const { port } = await listen();
    const missing = await post(port, {}, '{}', { sign: false, declaredLength: MAX_REQUEST_BODY_BYTES + 1 });
    expect(missing.status).toBe(401);
  });

  it('returns 413 for a chunked oversized body', async () => {
    const { port } = await listen();
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        {
          hostname: '127.0.0.1',
          port,
          method: 'POST',
          path: '/mcp',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'transfer-encoding': 'chunked',
            ...CREDS,
            'x-gateway-s2s': signV3({ body: OVERSIZED, headers: CREDS }),
          },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        },
      );
      req.setTimeout(5000, () => req.destroy(new Error('timeout')));
      req.on('error', reject);
      req.end(OVERSIZED);
    });
    expect(status).toBe(413);
  });

  it('serves a normal initialize and tools/list', async () => {
    const { server } = await listen();
    const init = await postMcp(server, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } },
    });
    expect(init.status).toBe(200);
    const list = await postMcp(server, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect(list.status).toBe(200);
    expect(list.json.result.tools.length).toBeGreaterThan(0);
  });

  it('rejects tools/call with >10000 argument elements without dispatching', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { server } = await listen();
    const args = { filter: { ids: new Array(MAX_TOOL_INPUT_ELEMENTS).fill(1) } };
    const res = await postMcp(server, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'dickerdata_list_invoices', arguments: args },
    });
    expect(res.status).toBe(200);
    const result = res.json.result;
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Tool input exceeds the maximum of 10000 elements');
    expect(result.content[0].text).not.toContain('dickerdata_list_invoices');
    // No tool ran: nothing went out to Dicker.
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
