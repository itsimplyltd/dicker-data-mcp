import type { Tool } from '@modelcontextprotocol/server';
import { listAdobeOrders, listAdobeSubscriptions, previewAdobeRenewal } from '../client.js';
import type { DickerDataCredentials } from '../types.js';
import type { CallToolResult } from './types.js';
import { errorResult, requireCredentials, textResult } from './shared.js';
import { dateArg, dateRange, InputError, requireString } from './subscriptions.js';

// The customer ID goes into a URL path, so it is held to a strict allow-list
// (and percent-encoded again in the client). Nothing that could change the path
// or add a query/fragment can pass: no slash, dot, percent, ?, # or whitespace.
const ADOBE_CUSTOMER_ID = /^[A-Za-z0-9-]{1,64}$/;
const OFFER_ID = /^[A-Za-z0-9_-]{1,64}$/;
const ORDER_TYPE = /^[A-Za-z0-9_-]{1,32}$/;
export const MAX_ADOBE_ORDERS_LIMIT = 100;

const ID_NOTE =
  "adobeCustomerId is Adobe's own customer ID (as Dicker holds it), NOT a Microsoft tenant ID.";
const SCHEMA_NOTE = 'Dicker does not document the response fields, so the response is passed through untyped.';

function adobeCustomerIdArg(args: Record<string, unknown>): string {
  const id = requireString(args, 'adobeCustomerId');
  if (!ADOBE_CUSTOMER_ID.test(id)) {
    throw new InputError('adobeCustomerId must be 1 to 64 letters, digits or hyphens (Adobe customer ID, not a Microsoft tenant ID).');
  }
  return id;
}

function optionalToken(args: Record<string, unknown>, key: string, pattern: RegExp): string | undefined {
  const v = args[key];
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string' || !pattern.test(v.trim())) {
    throw new InputError(`${key} contains characters that are not allowed or is too long.`);
  }
  return v.trim();
}

function optionalInt(args: Record<string, unknown>, key: string, min: number, max: number): number | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
    throw new InputError(`${key} must be an integer from ${min} to ${max}.`);
  }
  return v;
}

const adobeCustomerIdProp = {
  type: 'string',
  description: "Adobe's own customer ID, NOT a Microsoft tenant ID. 1 to 64 letters, digits or hyphens.",
} as const;

export const ADOBE_TOOLS: Tool[] = [
  {
    name: 'dickerdata_list_adobe_subscriptions',
    description: `List a customer's Adobe subscriptions via GET /api/Adobe/Tenant/{id}/Subscriptions. Read-only. ${ID_NOTE} ${SCHEMA_NOTE}`,
    inputSchema: { type: 'object', properties: { adobeCustomerId: adobeCustomerIdProp }, required: ['adobeCustomerId'] },
  },
  {
    name: 'dickerdata_preview_adobe_renewal',
    description: `Preview the Adobe renewal for a customer via GET /api/Adobe/PreviewRenewal. Read-only: it previews only and does not create, schedule or change a renewal. ${ID_NOTE} ${SCHEMA_NOTE}`,
    inputSchema: { type: 'object', properties: { adobeCustomerId: adobeCustomerIdProp }, required: ['adobeCustomerId'] },
  },
  {
    name: 'dickerdata_list_adobe_orders',
    description: `List a customer's Adobe orders via GET /api/Adobe/Tenant/{id}/Orders. Read-only; it never places an order. Optional filters: startDate and endDate (YYYY-MM-DD, at most 366 days apart when both are given), offerId, orderType, and paging with limit (1-${MAX_ADOBE_ORDERS_LIMIT}) and offset. ${ID_NOTE} ${SCHEMA_NOTE}`,
    inputSchema: {
      type: 'object',
      properties: {
        adobeCustomerId: adobeCustomerIdProp,
        startDate: { type: 'string', description: 'Earliest order date, YYYY-MM-DD.' },
        endDate: { type: 'string', description: 'Latest order date, YYYY-MM-DD.' },
        offerId: { type: 'string', description: 'Adobe offer ID filter (letters, digits, hyphen, underscore).' },
        orderType: { type: 'string', description: 'Order type filter (allowed values are not documented by Dicker).' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_ADOBE_ORDERS_LIMIT, description: 'Page size, 1 to 100.' },
        offset: { type: 'integer', minimum: 0, description: 'Rows to skip, 0 or more.' },
      },
      required: ['adobeCustomerId'],
    },
  },
];

export async function handleAdobeTool(
  name: string,
  args: Record<string, unknown>,
  creds: DickerDataCredentials | null
): Promise<CallToolResult> {
  const missing = requireCredentials(creds);
  if (missing) return missing;

  try {
    switch (name) {
      case 'dickerdata_list_adobe_subscriptions':
        return textResult(await listAdobeSubscriptions(creds!, adobeCustomerIdArg(args)));
      case 'dickerdata_preview_adobe_renewal':
        return textResult(await previewAdobeRenewal(creds!, adobeCustomerIdArg(args)));
      case 'dickerdata_list_adobe_orders': {
        const adobeCustomerId = adobeCustomerIdArg(args);
        const hasStart = args.startDate !== undefined && args.startDate !== null && args.startDate !== '';
        const hasEnd = args.endDate !== undefined && args.endDate !== null && args.endDate !== '';
        let startDate: string | undefined;
        let endDate: string | undefined;
        if (hasStart && hasEnd) [startDate, endDate] = dateRange(args, 'startDate', 'endDate');
        else if (hasStart) startDate = dateArg(args, 'startDate').text;
        else if (hasEnd) endDate = dateArg(args, 'endDate').text;
        return textResult(
          await listAdobeOrders(creds!, {
            adobeCustomerId,
            startDate,
            endDate,
            offerId: optionalToken(args, 'offerId', OFFER_ID),
            orderType: optionalToken(args, 'orderType', ORDER_TYPE),
            limit: optionalInt(args, 'limit', 1, MAX_ADOBE_ORDERS_LIMIT),
            offset: optionalInt(args, 'offset', 0, Number.MAX_SAFE_INTEGER),
          })
        );
      }
      default:
        return errorResult(`Unknown Adobe tool: ${name}`);
    }
  } catch (err) {
    return errorResult((err as Error).message);
  }
}
