import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearAccessKeyCache } from '../access-key.js';
import { buildCreateOrder, handleOrderTool } from '../tools/orders.js';
import { jsonResponse, keyResponse, textOf } from './test-helpers.js';

const validArgs = {
  customerPORef: 'PO-1',
  notes: 'urgent',
  deliveryContact: { phone: '0400000000', email: 'buyer@example.com' },
  deliveryAttention: 'Receiving',
  deliveryAddress: { companyName: 'Example Ltd', address01: '1 Test St', suburb: 'Testville', state: 'NSW', postcode: '2000' },
  partShipped: 'N',
  items: [{ partNumber: 'ABC123', quantity: 2, unitPrice: '10.00' }],
};

describe('handleOrderTool', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    clearAccessKeyCache();
    vi.stubEnv('DICKER_MAX_ORDER_VALUE', '1000');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('dickerdata_create_order sends OrderIn with Dicker field names and Bearer auth', async () => {
    const creds = { accountCode: 'ACC-ORD-1', accessToken: 'tok-ord-1' };
    fetchMock.mockResolvedValueOnce(keyResponse('ak-ord-1')).mockResolvedValueOnce(
      jsonResponse({ OrderOut: { Status: 'SUCCESS', SalesOrderNumber: 'SO12345' } })
    );

    const result = await handleOrderTool('dickerdata_create_order', validArgs, creds);

    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain('SO12345');

    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe('https://b2b-api.dickerdata.com.au/api/Order/CreateOrder');
    expect(init.headers.Authorization).toBe('Bearer ak-ord-1');
    const body = JSON.parse(init.body as string);
    expect(Object.keys(body)).toEqual(['OrderIn']);
    expect(body.OrderIn.Header).toEqual({ OrderNumber: 'PO-1', Notes: 'urgent' });
    expect(body.OrderIn.Delivery.DeliveryContact).toEqual({ Phone: '0400000000', Email: 'buyer@example.com' });
    expect(body.OrderIn.Delivery.Attention).toBe('Receiving');
    expect(body.OrderIn.Delivery.PartShipped).toBe('N');
    expect(body.OrderIn.Delivery.DeliveryAddress.Address01).toBe('1 Test St');
    expect(body.OrderIn.Items).toEqual([
      { Product: { PartNumber: 'ABC123', Quantity: '2', UnitPrice: '10.00', UnitOfMeasure: 'EACH' } },
    ]);
  });

  it('passes through serial numbers and enduser fields', () => {
    const order = buildCreateOrder({
      ...validArgs,
      items: [{ partNumber: 'P', quantity: 1, unitPrice: '9.99', serialNumbers: ['S1'], enduserFields: { Region: 'ANZ' } }],
    }) as Exclude<ReturnType<typeof buildCreateOrder>, string>;
    expect(order.items[0]).toEqual({
      Product: { PartNumber: 'P', Quantity: '1', UnitPrice: '9.99', UnitOfMeasure: 'EACH', SerialNumbers: ['S1'] },
      EnduserFields: { Region: 'ANZ' },
    });
  });

  it.each([
    ['no items', { ...validArgs, items: [] }, /items/],
    ['items not an array', { ...validArgs, items: 'ABC' }, /items/],
    ['item not an object', { ...validArgs, items: ['ABC'] }, /items\[1\]/],
    ['empty part number', { ...validArgs, items: [{ partNumber: ' ', quantity: 1, unitPrice: '1' }] }, /partNumber/],
    ['string quantity', { ...validArgs, items: [{ partNumber: 'P', quantity: '2', unitPrice: '1' }] }, /quantity/],
    ['fractional quantity', { ...validArgs, items: [{ partNumber: 'P', quantity: 1.5, unitPrice: '1' }] }, /quantity/],
    ['zero quantity', { ...validArgs, items: [{ partNumber: 'P', quantity: 0, unitPrice: '1' }] }, /quantity/],
    ['negative quantity', { ...validArgs, items: [{ partNumber: 'P', quantity: -1, unitPrice: '1' }] }, /quantity/],
    ['quantity over the per-line cap', { ...validArgs, items: [{ partNumber: 'P', quantity: 51, unitPrice: '1' }] }, /per-line maximum of 50/],
    ['missing price', { ...validArgs, items: [{ partNumber: 'P', quantity: 1 }] }, /unitPrice/],
    ['non-numeric price', { ...validArgs, items: [{ partNumber: 'P', quantity: 1, unitPrice: 'free' }] }, /unitPrice/],
    ['zero price', { ...validArgs, items: [{ partNumber: 'P', quantity: 1, unitPrice: '0' }] }, /unitPrice/],
    ['too many lines', { ...validArgs, items: Array.from({ length: 21 }, (_, i) => ({ partNumber: 'P' + i, quantity: 1, unitPrice: '1' })) }, /maximum is 20/],
    ['order over the value ceiling', { ...validArgs, items: [{ partNumber: 'P', quantity: 11, unitPrice: '100.00' }] }, /exceeds the configured ceiling/],
    ['bad serialNumbers', { ...validArgs, items: [{ partNumber: 'P', quantity: 1, unitPrice: '1', serialNumbers: [1] }] }, /serialNumbers/],
    ['no customerPORef', { ...validArgs, customerPORef: '' }, /customerPORef/],
    ['no contact email', { ...validArgs, deliveryContact: { phone: '1' } }, /deliveryContact/],
    ['bad partShipped', { ...validArgs, partShipped: 'maybe' }, /partShipped/],
    ['no address', { ...validArgs, deliveryAddress: undefined }, /deliveryAddress/],
    ['no attention', { ...validArgs, deliveryAttention: undefined }, /deliveryAttention/],
  ])('rejects %s without calling the vendor', async (_label, args, pattern) => {
    const creds = { accountCode: 'ACC-ORD-2', accessToken: 'tok-ord-2' };
    const result = await handleOrderTool('dickerdata_create_order', args, creds);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(pattern);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('accepts an order exactly at the ceiling and at the caps', () => {
    const atCeiling = buildCreateOrder({ ...validArgs, items: [{ partNumber: 'P', quantity: 10, unitPrice: '100.00' }] });
    expect(typeof atCeiling).toBe('object');
    const atCaps = buildCreateOrder(
      { ...validArgs, items: Array.from({ length: 3 }, (_, i) => ({ partNumber: 'P' + i, quantity: 2, unitPrice: '1' })) },
      { maxLines: 3, maxLineQuantity: 2, maxOrderValue: 6 }
    );
    expect(typeof atCaps).toBe('object');
  });

  it('refuses every order when DICKER_MAX_ORDER_VALUE is unset, without calling the vendor', async () => {
    vi.stubEnv('DICKER_MAX_ORDER_VALUE', '');
    const result = await handleOrderTool('dickerdata_create_order', validArgs, { accountCode: '000000', accessToken: 'fake' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/DICKER_MAX_ORDER_VALUE/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not need attention or an address when collecting', () => {
    const order = buildCreateOrder({
      ...validArgs, deliveryAttention: undefined, deliveryAddress: undefined, shippingMethod: 'Collect',
    });
    expect(typeof order).toBe('object');
  });

  it('re-exchanges the AccessKey and retries once when Dicker returns 401 on GetOrderDetails', async () => {
    const creds = { accountCode: 'ACC-ORD-3', accessToken: 'tok-ord-3' };
    fetchMock
      .mockResolvedValueOnce(keyResponse('ak-stale'))
      .mockResolvedValueOnce(jsonResponse({}, 401))
      .mockResolvedValueOnce(keyResponse('ak-fresh'))
      .mockResolvedValueOnce(jsonResponse({ OrderNumber: 'SO99999' }));

    const result = await handleOrderTool('dickerdata_get_order_details', { orderNumber: 'SO99999' }, creds);

    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain('SO99999');
    expect(fetchMock).toHaveBeenCalledTimes(4);

    const [finalUrl, finalInit] = fetchMock.mock.calls[3];
    expect(finalInit.headers.Authorization).toBe('Bearer ak-fresh');
    const parsed = new URL(finalUrl as string);
    expect(parsed.searchParams.get('request.in.orderNumber')).toBe('SO99999');
    expect([...parsed.searchParams.keys()].some((k) => /token|accesskey/i.test(k))).toBe(false);
  });

  it('dickerdata_get_consignment_status requires a consignmentNumber', async () => {
    const creds = { accountCode: 'ACC-ORD-4', accessToken: 'tok-ord-4' };
    const result = await handleOrderTool('dickerdata_get_consignment_status', {}, creds);
    expect(result.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
