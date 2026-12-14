import type { CallToolResult } from '../tools/types.js';

/** Extracts the text of the first content block, failing loudly if it isn't text. */
export function textOf(result: CallToolResult): string {
  const block = result.content?.[0];
  if (!block || block.type !== 'text') {
    throw new Error(`Expected a text content block, got: ${JSON.stringify(block)}`);
  }
  return block.text;
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** A GRANTED AccessKeyRequest response whose key expires `ttlMs` from now. */
export function keyResponse(accessKey: string, ttlMs = 3_600_000): Response {
  return jsonResponse({
    TransactionID: 'tx',
    AccessKey: accessKey,
    CreationDateTime: new Date().toISOString(),
    ExpireDateTime: new Date(Date.now() + ttlMs).toISOString(),
    Status: 'GRANTED',
    Message: '',
  });
}
