import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearAccessKeyCache, getBaseUrl, REFRESH_SKEW_MS } from '../access-key.js';
import {
  createOrder,
  DickerDataApiError,
  DickerDataAuthError,
  getOrderDetails,
  getPrice,
  getPricing,
  MAX_GET_PRICE_PRODUCTS,
  requestAccessKey,
} from '../client.js';
import { jsonResponse, keyResponse } from './test-helpers.js';

const creds = { accountCode: 'ACC1', accessToken: 'tok-secret-1' };
const fetchMock = vi.fn();

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
  clearAccessKeyCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const keyCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/api/AccessKeyRequest'));

describe('requestAccessKey', () => {
  it('posts TransactionID/AccessToken/AccountCode with JSON headers and a DD-TransactionID', async () => {
    fetchMock.mockResolvedValueOnce(keyResponse('ak-123'));
    const result = await requestAccessKey(creds);

    expect(result.accessKey).toBe('ak-123');
    expect(result.expireAt).toBeGreaterThan(Date.now());
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://b2b-api.dickerdata.com.au/api/AccessKeyRequest');
    expect(init.method).toBe('POST');
    expect(init.headers['Content-Type']).toBe('application/json');
    expect(init.headers.Accept).toBe('application/json');
    const body = JSON.parse(init.body as string);
    expect(body).toMatchObject({ AccountCode: 'ACC1', AccessToken: 'tok-secret-1' });
    expect(body.TransactionID).toBe(init.headers['DD-TransactionID']);
  });

  it('parses ExpireDateTime with its AEST offset and 7 fractional digits', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ AccessKey: 'ak', Status: 'GRANTED', ExpireDateTime: '2019-10-28T12:39:07.4964521+11:00' })
    );
    expect((await requestAccessKey(creds)).expireAt).toBe(Date.parse('2019-10-28T01:39:07.496Z'));
  });

  it('turns DENIED into an error with Dicker\'s Message and no token', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ Status: 'DENIED', Message: 'Invalid token tok-secret-1 for account' })
    );
    const err = await requestAccessKey(creds).catch((e: Error) => e);
    expect(err).toBeInstanceOf(DickerDataAuthError);
    expect((err as Error).message).toMatch(/DENIED/);
    expect((err as Error).message).toMatch(/Invalid token \[redacted\] for account/);
    expect((err as Error).message).not.toContain('tok-secret-1');
  });

  it('turns a non-2xx response into an error with Dicker\'s Message', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ Message: 'Rate limit exceeded' }, 429));
    const err = await requestAccessKey(creds).catch((e: Error) => e);
    expect(err).toBeInstanceOf(DickerDataApiError);
    expect((err as Error).message).toMatch(/HTTP 429: Rate limit exceeded/);
  });
});

describe('access key caching', () => {
  it('fetches the key once and reuses it across calls', async () => {
    fetchMock
      .mockResolvedValueOnce(keyResponse('ak-1'))
      .mockResolvedValueOnce(jsonResponse({ SearchResult: [] }))
      .mockResolvedValueOnce(jsonResponse({ SearchResult: [] }));
    await getPricing(creds, ['A']);
    await getPricing(creds, ['B']);
    expect(keyCalls()).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('refreshes when the cached key is within the refresh window of expiry', async () => {
    fetchMock
      .mockResolvedValueOnce(keyResponse('ak-old', REFRESH_SKEW_MS - 1_000))
      .mockResolvedValueOnce(jsonResponse({}))
      .mockResolvedValueOnce(keyResponse('ak-new'))
      .mockResolvedValueOnce(jsonResponse({}));
    await getPricing(creds, ['A']);
    await getPricing(creds, ['A']);
    expect(keyCalls()).toHaveLength(2);
    expect(fetchMock.mock.calls[3][1].headers.Authorization).toBe('Bearer ak-new');
  });

  it('does not refresh a key that is comfortably inside its lifetime', async () => {
    fetchMock
      .mockResolvedValueOnce(keyResponse('ak-ok', REFRESH_SKEW_MS + 60_000))
      .mockResolvedValueOnce(jsonResponse({}))
      .mockResolvedValueOnce(jsonResponse({}));
    await getPricing(creds, ['A']);
    await getPricing(creds, ['A']);
    expect(keyCalls()).toHaveLength(1);
  });

  it('shares one in-flight key request between concurrent callers', async () => {
    let release!: (r: Response) => void;
    fetchMock.mockImplementation((url: string) =>
      String(url).endsWith('/api/AccessKeyRequest')
        ? new Promise<Response>((resolve) => { release = resolve; })
        : Promise.resolve(jsonResponse({}))
    );
    const calls = Promise.all([getPricing(creds, ['A']), getPricing(creds, ['B']), getPricing(creds, ['C'])]);
    await vi.waitFor(() => expect(keyCalls()).toHaveLength(1));
    release(keyResponse('ak-shared'));
    await calls;
    expect(keyCalls()).toHaveLength(1);
    const apiCalls = fetchMock.mock.calls.filter(([url]) => !String(url).endsWith('/api/AccessKeyRequest'));
    expect(apiCalls).toHaveLength(3);
    for (const [, init] of apiCalls) expect(init.headers.Authorization).toBe('Bearer ak-shared');
  });

  it('keys the cache on account and token hash: different tokens never share a key', async () => {
    const other = { accountCode: 'ACC1', accessToken: 'tok-secret-2' };
    fetchMock
      .mockResolvedValueOnce(keyResponse('ak-a'))
      .mockResolvedValueOnce(jsonResponse({}))
      .mockResolvedValueOnce(keyResponse('ak-b'))
      .mockResolvedValueOnce(jsonResponse({}));
    await getPricing(creds, ['A']);
    await getPricing(other, ['A']);
    expect(keyCalls()).toHaveLength(2);
    expect(fetchMock.mock.calls[3][1].headers.Authorization).toBe('Bearer ak-b');
  });

  it('never shares a key between tenants that would collide under a colon-join', async () => {
    fetchMock
      .mockResolvedValueOnce(keyResponse('ak-one'))
      .mockResolvedValueOnce(jsonResponse({}))
      .mockResolvedValueOnce(keyResponse('ak-two'))
      .mockResolvedValueOnce(jsonResponse({}));
    await getPricing({ accountCode: 'A:B', accessToken: 'C' }, ['X']);
    await getPricing({ accountCode: 'A', accessToken: 'B:C' }, ['X']);
    expect(keyCalls()).toHaveLength(2);
  });

  it('keeps staging and production keys apart', async () => {
    fetchMock
      .mockResolvedValueOnce(keyResponse('ak-prod'))
      .mockResolvedValueOnce(jsonResponse({}))
      .mockResolvedValueOnce(keyResponse('ak-stg'))
      .mockResolvedValueOnce(jsonResponse({}));
    await getPricing(creds, ['A']);
    vi.stubEnv('DICKERDATA_ENVIRONMENT', 'staging');
    await getPricing(creds, ['A']);
    expect(fetchMock.mock.calls[2][0]).toBe('https://b2b-api-test.dickerdata.com.au/api/AccessKeyRequest');
    expect(fetchMock.mock.calls[3][1].headers.Authorization).toBe('Bearer ak-stg');
  });

  it('hashes the token: a token equal to another token SHA-256 digest is a distinct tenant', async () => {
    const hashed = createHash('sha256').update('tok-secret-1').digest('hex');
    fetchMock
      .mockResolvedValueOnce(keyResponse('ak-raw'))
      .mockResolvedValueOnce(jsonResponse({}))
      .mockResolvedValueOnce(keyResponse('ak-hash'))
      .mockResolvedValueOnce(jsonResponse({}));
    await getPricing(creds, ['A']);
    await getPricing({ accountCode: 'ACC1', accessToken: hashed }, ['A']);
    expect(keyCalls()).toHaveLength(2);
  });
});

describe('401 handling', () => {
  it('evicts the key, fetches a new one and retries exactly once', async () => {
    fetchMock
      .mockResolvedValueOnce(keyResponse('ak-stale'))
      .mockResolvedValueOnce(jsonResponse({ Message: 'expired' }, 401))
      .mockResolvedValueOnce(keyResponse('ak-fresh'))
      .mockResolvedValueOnce(jsonResponse({ SearchResult: [{ PartNumber: 'ABC' }] }));
    const result = await getPricing(creds, ['ABC']);
    expect(result.SearchResult?.[0].PartNumber).toBe('ABC');
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls[1][1].headers.Authorization).toBe('Bearer ak-stale');
    expect(fetchMock.mock.calls[3][1].headers.Authorization).toBe('Bearer ak-fresh');
  });

  it('gives up after one retry and reports Dicker\'s message without secrets', async () => {
    fetchMock
      .mockResolvedValueOnce(keyResponse('ak-a'))
      .mockResolvedValueOnce(jsonResponse({ Message: 'Bad key ak-a / tok-secret-1' }, 401))
      .mockResolvedValueOnce(keyResponse('ak-b'))
      .mockResolvedValueOnce(jsonResponse({ Message: 'Bad key ak-b / tok-secret-1' }, 401));
    const err = await getPricing(creds, ['ABC']).catch((e: Error) => e);
    expect(err).toBeInstanceOf(DickerDataAuthError);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    const msg = (err as Error).message;
    expect(msg).toMatch(/HTTP 401: Bad key \[redacted\] \/ \[redacted\]/);
    expect(msg).not.toContain('tok-secret-1');
    expect(msg).not.toContain('ak-b');
  });

  it('retries a non-JSON 401 without a parse error', async () => {
    fetchMock
      .mockResolvedValueOnce(keyResponse('ak-a'))
      .mockResolvedValueOnce(new Response('Unauthorized', { status: 401 }))
      .mockResolvedValueOnce(keyResponse('ak-b'))
      .mockResolvedValueOnce(new Response('Unauthorized', { status: 401 }));
    await expect(getPricing(creds, ['ABC'])).rejects.toThrow('rejected the AccessKey: HTTP 401');
  });

  it('two concurrent 401s on the same key cause a single refresh', async () => {
    fetchMock.mockImplementation((url: string, init: { headers: Record<string, string> }) => {
      if (String(url).endsWith('/api/AccessKeyRequest')) {
        return Promise.resolve(keyResponse(fetchMock.mock.calls.filter(([u]) => String(u).endsWith('AccessKeyRequest')).length === 1 ? 'ak-1' : 'ak-2'));
      }
      return Promise.resolve(
        init.headers.Authorization === 'Bearer ak-1' ? jsonResponse({}, 401) : jsonResponse({ ok: true })
      );
    });
    await Promise.all([getPricing(creds, ['A']), getPricing(creds, ['B'])]);
    expect(keyCalls()).toHaveLength(2);
  });

  it('does not treat 403 as an expired key', async () => {
    fetchMock.mockResolvedValueOnce(keyResponse('ak-a')).mockResolvedValueOnce(jsonResponse({ Message: 'Forbidden' }, 403));
    await expect(getPricing(creds, ['A'])).rejects.toBeInstanceOf(DickerDataApiError);
    expect(keyCalls()).toHaveLength(1);
  });

  it('surfaces a DENIED key exchange from an API call', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ Status: 'DENIED', Message: 'Token revoked' }));
    await expect(getPricing(creds, ['A'])).rejects.toThrow(/DENIED.*Token revoked/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('request headers', () => {
  it.each([
    ['GET', () => getPricing(creds, ['A'])],
    ['POST', () => createOrder(creds, { items: [] })],
  ] as const)('%s calls send Bearer key, DD-TransactionID, DD-ApiVersion and JSON headers', async (method, call) => {
    fetchMock.mockResolvedValueOnce(keyResponse('ak-h')).mockResolvedValueOnce(jsonResponse({})).mockResolvedValueOnce(jsonResponse({}));
    await call();
    const [, init] = fetchMock.mock.calls[1];
    expect(init.method).toBe(method);
    expect(init.headers).toMatchObject({
      Authorization: 'Bearer ak-h',
      'DD-ApiVersion': '1.0',
      'Content-Type': 'application/json',
      Accept: 'application/json',
    });
    expect(init.headers['DD-TransactionID']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('uses a different DD-TransactionID on every request', async () => {
    fetchMock.mockResolvedValueOnce(keyResponse('ak-t')).mockImplementation(() => Promise.resolve(jsonResponse({})));
    await getPricing(creds, ['A']);
    await getPricing(creds, ['B']);
    expect(fetchMock.mock.calls[1][1].headers['DD-TransactionID']).not.toBe(
      fetchMock.mock.calls[2][1].headers['DD-TransactionID']
    );
  });

  it('never puts the token or key in the URL or body of an API call', async () => {
    fetchMock.mockResolvedValueOnce(keyResponse('ak-secret-key')).mockImplementation(() => Promise.resolve(jsonResponse({})));
    await getOrderDetails(creds, { orderNumber: 'SO1' });
    await createOrder(creds, { items: [] });
    for (const [url, init] of fetchMock.mock.calls.slice(1)) {
      expect(String(url)).not.toMatch(/tok-secret-1|ak-secret-key/);
      expect(String(init.body ?? '')).not.toMatch(/tok-secret-1|ak-secret-key/);
    }
  });

  it('honours DICKERDATA_API_VERSION', async () => {
    vi.stubEnv('DICKERDATA_API_VERSION', '2.0');
    fetchMock.mockResolvedValueOnce(keyResponse('ak')).mockResolvedValueOnce(jsonResponse({}));
    await getPricing(creds, ['A']);
    expect(fetchMock.mock.calls[1][1].headers['DD-ApiVersion']).toBe('2.0');
  });
});

describe('base URL', () => {
  it('defaults to production, selects staging, and lets DICKERDATA_BASE_URL win', () => {
    expect(getBaseUrl()).toBe('https://b2b-api.dickerdata.com.au');
    vi.stubEnv('DICKERDATA_ENVIRONMENT', 'staging');
    expect(getBaseUrl()).toBe('https://b2b-api-test.dickerdata.com.au');
    vi.stubEnv('DICKERDATA_BASE_URL', 'https://example.test/base/');
    expect(getBaseUrl()).toBe('https://example.test/base');
  });

  it('rejects a non-https base URL', () => {
    vi.stubEnv('DICKERDATA_BASE_URL', 'http://example.test');
    expect(() => getBaseUrl()).toThrow(/https/);
  });
});

describe('getPrice', () => {
  it('POSTs {Products} to /api/Dickerdata/GetPrice', async () => {
    fetchMock.mockResolvedValueOnce(keyResponse('ak-p')).mockResolvedValueOnce(jsonResponse({ ok: 1 }));
    await getPrice(creds, ['PN1', 'PN2']);
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe('https://b2b-api.dickerdata.com.au/api/Dickerdata/GetPrice');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ Products: ['PN1', 'PN2'] });
  });

  it('accepts exactly 500 part numbers and rejects 501 before any request', async () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => `PN${i}`);
    fetchMock.mockResolvedValueOnce(keyResponse('ak-p')).mockResolvedValueOnce(jsonResponse({}));
    await getPrice(creds, many(MAX_GET_PRICE_PRODUCTS));
    fetchMock.mockClear();
    await expect(getPrice(creds, many(MAX_GET_PRICE_PRODUCTS + 1))).rejects.toThrow(/at most 500/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
