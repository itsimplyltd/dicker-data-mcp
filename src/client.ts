import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { logger } from './utils/logger.js';
import {
  DickerDataApiError,
  DickerDataAuthError,
  getAccessKey,
  getApiVersion,
  getBaseUrl,
  invalidateAccessKey,
  redact,
  requestAccessKey,
  responseMessages,
} from './access-key.js';
import type {
  DickerDataCredentials,
  OrderItem,
  OrderDelivery,
  OrderHeader,
  PricingResponse,
  UntypedVendorResponse,
} from './types.js';

export { DickerDataApiError, DickerDataAuthError, requestAccessKey };

/** Dicker Data's GetPrice accepts at most this many part numbers per call. */
export const MAX_GET_PRICE_PRODUCTS = 500;

// Request-scoped credential store. In gateway mode the HTTP layer runs each
// request inside runWithCredentials({accountCode, accessToken});
// getCredentials() reads from it. Falls back to process.env for
// stdio/single-tenant mode.
const credStore = new AsyncLocalStorage<DickerDataCredentials>();

export function runWithCredentials<T>(creds: DickerDataCredentials, fn: () => T): T {
  return credStore.run(creds, fn);
}

export function getCredentials(): DickerDataCredentials | null {
  const scoped = credStore.getStore();
  if (scoped?.accountCode && scoped?.accessToken) return scoped;
  const accountCode = process.env.DICKERDATA_ACCOUNT_CODE;
  const accessToken = process.env.DICKERDATA_ACCESS_TOKEN;
  if (!accountCode || !accessToken) {
    logger.warn('Missing credentials', { hasAccountCode: !!accountCode, hasAccessToken: !!accessToken });
    return null;
  }
  return { accountCode, accessToken };
}

/**
 * Flattens a nested object into dotted query-string keys, matching the
 * .NET model-binding convention Dicker Data's GET endpoints use (e.g.
 * `request.in.orderNumber`). Arrays become repeated keys
 * (`?products=A&products=B`).
 */
function buildQuery(params: Record<string, unknown>): URLSearchParams {
  const qs = new URLSearchParams();
  const walk = (obj: Record<string, unknown>, path: string) => {
    for (const [k, v] of Object.entries(obj)) {
      if (v === undefined || v === null) continue;
      const key = path ? `${path}.${k}` : k;
      if (Array.isArray(v)) {
        for (const item of v) qs.append(key, String(item));
      } else if (typeof v === 'object') {
        walk(v as Record<string, unknown>, key);
      } else {
        qs.append(key, String(v));
      }
    }
  };
  walk(params, '');
  return qs;
}

/**
 * Every API call goes through here. Sends the headers Dicker documents
 * (Bearer AccessKey, DD-TransactionID, DD-ApiVersion, JSON content type), and
 * on a 401 evicts the rejected key, fetches a fresh one and retries exactly
 * once. Errors carry Dicker's message but never the token or AccessKey.
 */
async function apiRequest<T>(
  creds: DickerDataCredentials,
  method: 'GET' | 'POST',
  path: string,
  opts: { query?: URLSearchParams; body?: unknown } = {}
): Promise<T> {
  const qs = opts.query?.toString();
  const url = `${getBaseUrl()}${path}${qs ? `?${qs}` : ''}`;

  for (let attempt = 0; ; attempt++) {
    const accessKey = await getAccessKey(creds);
    const res = await fetch(url, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${accessKey}`,
        'DD-TransactionID': randomUUID(),
        'DD-ApiVersion': getApiVersion(),
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal: AbortSignal.timeout(15_000),
    });

    if (res.status === 401 && attempt === 0) {
      await res.body?.cancel().catch(() => undefined);
      invalidateAccessKey(creds, accessKey);
      continue;
    }

    if (!res.ok) {
      let detail = '';
      try {
        detail = redact(responseMessages(await res.json())[0] ?? '', [creds.accessToken, accessKey]);
        detail = detail.replace(/https?:\/\/\S+\?\S*/gi, '[redacted URL]');
      } catch {
        // Non-JSON error body: report the status alone.
      }
      const message = `Dicker Data ${path} ${res.status === 401 ? 'rejected the AccessKey' : 'failed'}: HTTP ${res.status}${detail ? `: ${detail}` : ''}`;
      throw res.status === 401 ? new DickerDataAuthError(message) : new DickerDataApiError(message, res.status);
    }
    return (await res.json()) as T;
  }
}

// ---------------------------------------------------------------------
// Pricing
// ---------------------------------------------------------------------

/**
 * GET /api/PricingRequest - product pricing/stock lookup by product code list.
 * This is Dicker's price-list (datafeed), which may lag the live account price
 * and stock.
 */
export async function getPricing(creds: DickerDataCredentials, products: string[]): Promise<PricingResponse> {
  return apiRequest<PricingResponse>(creds, 'GET', '/api/PricingRequest', {
    query: buildQuery({ pricingRequest: { messageID: randomUUID(), products } }),
  });
}

/**
 * POST /api/Dickerdata/GetPrice - live account price and stock for up to 500
 * part numbers in one call. Callers must stay within MAX_GET_PRICE_PRODUCTS;
 * this is enforced here as well as in the tool so no caller can burn requests
 * on a call Dicker will refuse. Dicker's response schema is undocumented, so
 * the JSON is passed through untouched.
 */
export async function getPrice(creds: DickerDataCredentials, products: string[]): Promise<UntypedVendorResponse> {
  if (products.length === 0) {
    throw new DickerDataApiError('GetPrice needs at least one part number.');
  }
  if (products.length > MAX_GET_PRICE_PRODUCTS) {
    throw new DickerDataApiError(
      `GetPrice accepts at most ${MAX_GET_PRICE_PRODUCTS} part numbers per call (got ${products.length}).`
    );
  }
  return apiRequest<UntypedVendorResponse>(creds, 'POST', '/api/Dickerdata/GetPrice', {
    body: { Products: products },
  });
}

// ---------------------------------------------------------------------
// Orders
// ---------------------------------------------------------------------

export interface CreateOrderInput {
  header?: OrderHeader;
  delivery?: OrderDelivery;
  items: OrderItem[];
}

/** POST /api/Order/CreateOrder. The order is charged to the account the token belongs to. */
export async function createOrder(
  creds: DickerDataCredentials,
  order: CreateOrderInput
): Promise<UntypedVendorResponse> {
  return apiRequest<UntypedVendorResponse>(creds, 'POST', '/api/Order/CreateOrder', {
    body: {
      OrderIn: {
        Header: order.header,
        Delivery: order.delivery,
        Items: order.items,
      },
    },
  });
}

/** GET /api/GetOrderDetails - a single order by order number, account code, or customer PO reference. */
export async function getOrderDetails(
  creds: DickerDataCredentials,
  opts: { orderNumber?: string; accountCode?: string; customerPORef?: string }
): Promise<UntypedVendorResponse> {
  return apiRequest<UntypedVendorResponse>(creds, 'GET', '/api/GetOrderDetails', {
    query: buildQuery({
      request: {
        in: {
          orderNumber: opts.orderNumber,
          accountCode: opts.accountCode,
          customerPORef: opts.customerPORef,
        },
      },
    }),
  });
}

/** GET /api/GetOrderDetailsList - orders matching account code / order / backorder / customer PO number. */
export async function getOrderDetailsList(
  creds: DickerDataCredentials,
  opts: { accountCode?: string; orderNumber?: string; backorderNumber?: string; customerPONumber?: string }
): Promise<UntypedVendorResponse> {
  return apiRequest<UntypedVendorResponse>(creds, 'GET', '/api/GetOrderDetailsList', {
    query: buildQuery({
      request: {
        accountCode: opts.accountCode,
        orderNumber: opts.orderNumber,
        backorderNumber: opts.backorderNumber,
        customerPONumber: opts.customerPONumber,
      },
    }),
  });
}

/** GET /api/GetOrderSerials - shipped serial numbers for an order. */
export async function getOrderSerials(
  creds: DickerDataCredentials,
  orderNumber: string,
  orderSuffix?: string
): Promise<UntypedVendorResponse> {
  return apiRequest<UntypedVendorResponse>(creds, 'GET', '/api/GetOrderSerials', {
    query: buildQuery({ orderNumber, orderSuffix }),
  });
}

/** GET /api/Order/GetConsignmentStatus - shipping/tracking status for a consignment. */
export async function getConsignmentStatus(
  creds: DickerDataCredentials,
  consignmentNumber: string
): Promise<UntypedVendorResponse> {
  return apiRequest<UntypedVendorResponse>(creds, 'GET', '/api/Order/GetConsignmentStatus', {
    query: buildQuery({ request: { consignmentNumber } }),
  });
}

// ---------------------------------------------------------------------
// Account
// ---------------------------------------------------------------------

/** GET /api/Account/Invoice - invoices within a date range. */
export async function listInvoices(
  creds: DickerDataCredentials,
  opts: { startDate?: string; endDate?: string }
): Promise<UntypedVendorResponse> {
  return apiRequest<UntypedVendorResponse>(creds, 'GET', '/api/Account/Invoice', {
    query: buildQuery({ request: { startDate: opts.startDate, endDate: opts.endDate } }),
  });
}

/** GET /api/Account/InvoiceDetails - line-item detail for a sales order/invoice. */
export async function getInvoiceDetails(
  creds: DickerDataCredentials,
  opts: { salesOrderNumber: string; salesOrderNumberSuffix?: string; includeCustomerQualification?: boolean }
): Promise<UntypedVendorResponse> {
  return apiRequest<UntypedVendorResponse>(creds, 'GET', '/api/Account/InvoiceDetails', {
    query: buildQuery({
      request: {
        salesOrderNumber: opts.salesOrderNumber,
        salesOrderNumberSuffix: opts.salesOrderNumberSuffix,
        includeCustomerQualification:
          opts.includeCustomerQualification !== undefined ? String(opts.includeCustomerQualification) : undefined,
      },
    }),
  });
}
