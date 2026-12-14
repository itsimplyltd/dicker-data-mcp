import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRequestFactory } from '../server.js';
import { buildToolSurface } from '../tools/index.js';
import { getEnvCredentials } from '../client.js';

// The verifier is vendored byte-for-byte from the gateway repo's s2s/s2s-v3.ts.
// Re-vendor it deliberately, then update this pin. Line endings are normalised
// so a CRLF working copy hashes the same as the committed LF file.
const VENDORED_SHA256 = '3160ee243febcf990c4eb84f514c254a7d9a98592fa1d9b53888f1ad0dde11b0';

describe('vendored S2S v3 verifier', () => {
  it('matches the pinned hash of the canonical copy', () => {
    const text = readFileSync(resolve(__dirname, '..', 'itsl', 's2s-v3.ts'), 'utf8').replace(/\r\n/g, '\n');
    expect(createHash('sha256').update(text, 'utf8').digest('hex')).toBe(VENDORED_SHA256);
  });
});

describe('local modes (stdio and AUTH_MODE=env)', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('stdio factory builds without request info and reads credentials from the environment', () => {
    vi.stubEnv('DICKERDATA_ACCOUNT_CODE', '000000');
    vi.stubEnv('DICKERDATA_ACCESS_TOKEN', 'fake-token-not-real');
    expect(getEnvCredentials()).toEqual({ accountCode: '000000', accessToken: 'fake-token-not-real' });
    expect(() => createRequestFactory('stdio')({} as never)).not.toThrow();
  });

  it('with no environment credentials, tools return an error result rather than throwing', async () => {
    vi.stubEnv('DICKERDATA_ACCOUNT_CODE', '');
    vi.stubEnv('DICKERDATA_ACCESS_TOKEN', '');
    expect(getEnvCredentials()).toBeNull();
    const surface = buildToolSurface({ creds: null, writeEnabled: false });
    const result = await surface.call('dickerdata_list_invoices', {});
    expect(result.isError).toBe(true);
  });

  it('stdio exposes order placement only when DICKER_ENABLE_ORDERS=true', async () => {
    const { writeToolsAllowed } = await import('../context.js');
    expect(writeToolsAllowed({ mode: 'stdio', tier: 'read', s2sVersion: undefined, env: {} as NodeJS.ProcessEnv })).toBe(false);
    expect(writeToolsAllowed({ mode: 'stdio', tier: 'read', s2sVersion: undefined, env: { DICKER_ENABLE_ORDERS: 'true', DICKER_MAX_ORDER_VALUE: '500' } as NodeJS.ProcessEnv })).toBe(true);
  });
});
