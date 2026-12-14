import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handlePricingTool, PRICING_TOOLS } from '../tools/pricing.js';
import { clearAccessKeyCache } from '../access-key.js';
import { runWithCredentials } from '../client.js';
import { jsonResponse, keyResponse, textOf } from './test-helpers.js';

describe('pricing tool descriptions', () => {
  it('the feed tool does not claim live pricing; the live tool says it is live', () => {
    const feed = PRICING_TOOLS.find((t) => t.name === 'dickerdata_get_pricing')!;
    const claims = (feed.description ?? '').replace(/may lag your live account price and stock/gi, '');
    expect(claims).not.toMatch(/\blive\b/i);
    expect(feed.description).toContain('PricingRequest');
    const live = PRICING_TOOLS.find((t) => t.name === 'dickerdata_get_price')!;
    expect(live.description).toContain('GetPrice');
    expect(live.description).toMatch(/500/);
  });
});

describe('handlePricingTool', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    clearAccessKeyCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('dickerdata_get_pricing exchanges an AccessKey then queries by product codes', async () => {
    const creds = { accountCode: 'ACC-TOOL-1', accessToken: 'tok-tool-1' };
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({ AccessKey: 'ak-tool-1', ExpireDateTime: new Date(Date.now() + 600_000).toISOString() })
      )
      .mockResolvedValueOnce(
        jsonResponse({ SearchResult: [{ PartNumber: 'ABC123', UnitPrice: '10.00', SOH: '5' }] })
      );

    const result = await runWithCredentials(creds, () =>
      handlePricingTool('dickerdata_get_pricing', { productCodes: ['ABC123'] })
    );

    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain('ABC123');

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const accessKeyCall = fetchMock.mock.calls[0];
    expect(accessKeyCall[0]).toBe('https://b2b-api.dickerdata.com.au/api/AccessKeyRequest');

    const pricingUrl = new URL(fetchMock.mock.calls[1][0] as string);
    expect(pricingUrl.pathname).toBe('/api/PricingRequest');
    expect(pricingUrl.searchParams.getAll('pricingRequest.products')).toEqual(['ABC123']);
    expect(fetchMock.mock.calls[1][1].headers.Authorization).toBe('Bearer ak-tool-1');
    expect([...pricingUrl.searchParams.keys()].some((k) => /token|accesskey/i.test(k))).toBe(false);
  });

  it('dickerdata_get_pricing rejects an empty productCodes array without calling the vendor', async () => {
    const creds = { accountCode: 'ACC-TOOL-2', accessToken: 'tok-tool-2' };

    const result = await runWithCredentials(creds, () =>
      handlePricingTool('dickerdata_get_pricing', { productCodes: [] })
    );

    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/non-empty array/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns an error result when no credentials are configured', async () => {
    const result = await handlePricingTool('dickerdata_get_pricing', { productCodes: ['ABC123'] });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/No Dicker Data credentials/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('dickerdata_get_price POSTs the live GetPrice body with Bearer auth', async () => {
    const creds = { accountCode: 'ACC-TOOL-3', accessToken: 'tok-tool-3' };
    fetchMock
      .mockResolvedValueOnce(keyResponse('ak-tool-3'))
      .mockResolvedValueOnce(jsonResponse({ Products: [{ PartNumber: 'XYZ999', Price: 99 }] }));

    const result = await runWithCredentials(creds, () =>
      handlePricingTool('dickerdata_get_price', { productCodes: ['XYZ999', ' ABC '] })
    );

    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain('XYZ999');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe('https://b2b-api.dickerdata.com.au/api/Dickerdata/GetPrice');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer ak-tool-3');
    expect(JSON.parse(init.body as string)).toEqual({ Products: ['XYZ999', 'ABC'] });
  });

  it('dickerdata_get_price still accepts a single productCode', async () => {
    const creds = { accountCode: 'ACC-TOOL-5', accessToken: 'tok-tool-5' };
    fetchMock.mockResolvedValueOnce(keyResponse('ak-5')).mockResolvedValueOnce(jsonResponse({}));
    await runWithCredentials(creds, () => handlePricingTool('dickerdata_get_price', { productCode: 'ONE' }));
    expect(JSON.parse(fetchMock.mock.calls[1][1].body as string)).toEqual({ Products: ['ONE'] });
  });

  it('dickerdata_get_price accepts 500 part numbers and rejects 501 with a tool error', async () => {
    const creds = { accountCode: 'ACC-TOOL-4', accessToken: 'tok-tool-4' };
    const many = (n: number) => Array.from({ length: n }, (_, i) => `PN${i}`);
    fetchMock.mockResolvedValueOnce(keyResponse('ak-4')).mockResolvedValueOnce(jsonResponse({}));
    const ok = await runWithCredentials(creds, () => handlePricingTool('dickerdata_get_price', { productCodes: many(500) }));
    expect(ok.isError).toBeUndefined();

    fetchMock.mockClear();
    const tooMany = await runWithCredentials(creds, () =>
      handlePricingTool('dickerdata_get_price', { productCodes: many(501) })
    );
    expect(tooMany.isError).toBe(true);
    expect(textOf(tooMany)).toMatch(/501.*at most 500/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('dickerdata_get_price requires at least one part number without calling fetch', async () => {
    const result = await runWithCredentials({ accountCode: 'ACC-MISSING', accessToken: 'tok-missing' }, () =>
      handlePricingTool('dickerdata_get_price', {})
    );
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('productCodes');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
