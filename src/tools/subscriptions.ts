import type { Tool } from '@modelcontextprotocol/server';
import {
  getCspInvoiceReport,
  getCustomerEntitlements,
  getSubscriptionRenewalDetail,
  getTenantIdByDomain,
} from '../client.js';
import type { DickerDataCredentials } from '../types.js';
import type { CallToolResult } from './types.js';
import { errorResult, requireCredentials, textResult } from './shared.js';

/** Longest date range accepted by the range tools. Every call counts against Dicker's 1600/day limit. */
export const MAX_RANGE_DAYS = 366;
const MAX_ID_LENGTH = 200;

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/i;

// Two Dicker endpoints fail on production (2026-12-16; raised with Dicker support):
// GetSubscriptionDetails always answers "unexpected error", and GetAnnuityList
// rejects every annuityType tried. Until Dicker answers, the first is served from
// the renewal endpoint and the second is refused here without calling Dicker.
// The client functions for both are kept, so restoring them is a change here only.
const DETAILS_UNSUPPORTED_FILTERS = ['subscriptionReference', 'stockCode', 'subscriptionType'] as const;
export const ANNUITY_UNAVAILABLE =
  'dickerdata_list_annuity is temporarily unavailable: the Dicker Data endpoint behind it is failing and has been raised with Dicker support. Retrying will not help. For Microsoft subscription billing use dickerdata_csp_invoice_report; for a customer\'s current subscriptions use dickerdata_get_subscription_renewal.';

class InputError extends Error {}

function requireString(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  if (typeof v !== 'string' || !v.trim()) throw new InputError(`${key} is required.`);
  return v.trim();
}

function optionalId(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string' || !v.trim()) throw new InputError(`${key} must be a non-empty string.`);
  const t = v.trim();
  if (t.length > MAX_ID_LENGTH) throw new InputError(`${key} must be at most ${MAX_ID_LENGTH} characters.`);
  return t;
}

function tenantIdArg(args: Record<string, unknown>): string {
  const t = requireString(args, 'tenantId');
  if (!GUID.test(t)) throw new InputError('tenantId must be a GUID, e.g. 00000000-0000-4000-8000-000000000001.');
  return t;
}

function dateArg(args: Record<string, unknown>, key: string): { text: string; ms: number } {
  const text = requireString(args, key);
  const m = DATE.exec(text);
  const ms = m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : NaN;
  const d = new Date(ms);
  if (!m || Number.isNaN(ms) || d.getUTCMonth() !== Number(m[2]) - 1 || d.getUTCDate() !== Number(m[3])) {
    throw new InputError(`${key} must be a real date in YYYY-MM-DD format, e.g. 2026-01-31.`);
  }
  return { text, ms };
}

function dateRange(args: Record<string, unknown>, startKey: string, endKey: string): [string, string] {
  const start = dateArg(args, startKey);
  const end = dateArg(args, endKey);
  if (end.ms < start.ms) throw new InputError(`${endKey} must not be before ${startKey}.`);
  if ((end.ms - start.ms) / 86_400_000 > MAX_RANGE_DAYS) {
    throw new InputError(`The range from ${startKey} to ${endKey} is longer than ${MAX_RANGE_DAYS} days; split it into shorter calls.`);
  }
  return [start.text, end.text];
}

const tenantIdProp = {
  type: 'string',
  description: 'Microsoft tenant ID (GUID) of the customer, e.g. from dickerdata_get_tenant_by_domain.',
} as const;

export const SUBSCRIPTION_TOOLS: Tool[] = [
  {
    name: 'dickerdata_get_tenant_by_domain',
    description:
      'Look up the Microsoft tenant ID for a customer domain via POST /api/Subscriptions/GetTenantIdByDomain. Read-only. Response shape is not documented by Dicker and is passed through.',
    inputSchema: {
      type: 'object',
      properties: { domain: { type: 'string', description: 'Customer domain name, e.g. contoso.example.' } },
      required: ['domain'],
    },
  },
  {
    name: 'dickerdata_get_subscription_details',
    description:
      'Microsoft CSP subscriptions for a tenant. Read-only. Dicker\'s own details endpoint is failing, so for now this returns the same data as dickerdata_get_subscription_renewal; use that tool directly and do not call both. Only tenantId, subscriptionId and orderId work at the moment. Response shape is not documented by Dicker and is passed through.',
    inputSchema: {
      type: 'object',
      properties: {
        tenantId: tenantIdProp,
        subscriptionId: { type: 'string' },
        subscriptionReference: { type: 'string', description: 'Temporarily unsupported; leave out.' },
        stockCode: { type: 'string', description: 'Temporarily unsupported; leave out.' },
        subscriptionType: { type: 'string', description: 'Temporarily unsupported; leave out.' },
        orderId: { type: 'string' },
      },
      required: ['tenantId'],
    },
  },
  {
    name: 'dickerdata_get_subscription_renewal',
    description:
      'Microsoft CSP subscriptions for a customer, with quantity, term end, auto-renew and scheduled changes, via POST /api/Microsoft/GetSubscriptionRenewalDetail. Read-only; it does not schedule or change a renewal. Giving only tenantId lists all of that customer\'s subscriptions; subscriptionId and orderId narrow it. Response shape is not documented by Dicker and is passed through.',
    inputSchema: {
      type: 'object',
      properties: { tenantId: tenantIdProp, subscriptionId: { type: 'string' }, orderId: { type: 'string' } },
      required: ['tenantId'],
    },
  },
  {
    name: 'dickerdata_get_customer_entitlements',
    description:
      'Microsoft entitlements for a customer tenant via GET /api/Microsoft/GetCustomerEntitlements. Read-only. Response shape is not documented by Dicker and is passed through.',
    inputSchema: { type: 'object', properties: { tenantId: tenantIdProp }, required: ['tenantId'] },
  },
  {
    name: 'dickerdata_list_annuity',
    description:
      'TEMPORARILY UNAVAILABLE: do not call. Annuity (recurring billing) lines; the Dicker endpoint is failing and has been raised with Dicker support. Use dickerdata_csp_invoice_report for Microsoft subscription billing instead. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        annuityType: { type: 'string', description: 'Annuity type as Dicker names it (allowed values are not documented).' },
        startBillingDate: { type: 'string', description: 'Start billing date, YYYY-MM-DD.' },
        endBillingDate: { type: 'string', description: 'End billing date, YYYY-MM-DD.' },
      },
      required: ['annuityType', 'startBillingDate', 'endBillingDate'],
    },
  },
  {
    name: 'dickerdata_csp_invoice_report',
    description: `Microsoft CSP invoice report via POST /api/Subscriptions/CSPInvoiceReport. Read-only. The invoice-date range is at most ${MAX_RANGE_DAYS} days.`,
    inputSchema: {
      type: 'object',
      properties: {
        invoiceStartDate: { type: 'string', description: 'Start invoice date, YYYY-MM-DD.' },
        invoiceEndDate: { type: 'string', description: 'End invoice date, YYYY-MM-DD.' },
      },
      required: ['invoiceStartDate', 'invoiceEndDate'],
    },
  },
];

export async function handleSubscriptionTool(
  name: string,
  args: Record<string, unknown>,
  creds: DickerDataCredentials | null
): Promise<CallToolResult> {
  const missing = requireCredentials(creds);
  if (missing) return missing;

  try {
    switch (name) {
      case 'dickerdata_get_tenant_by_domain': {
        const domain = requireString(args, 'domain').toLowerCase();
        if (!HOSTNAME.test(domain)) return errorResult('domain must be a hostname, e.g. contoso.example.');
        return textResult(await getTenantIdByDomain(creds!, domain));
      }
      case 'dickerdata_get_subscription_details': {
        const tenantId = tenantIdArg(args);
        const subscriptionId = optionalId(args, 'subscriptionId');
        const orderId = optionalId(args, 'orderId');
        // Refused rather than ignored: dropping a filter would return more than was asked for.
        const unsupported = DETAILS_UNSUPPORTED_FILTERS.filter((k) => optionalId(args, k) !== undefined);
        if (unsupported.length > 0) {
          return errorResult(
            `${unsupported.join(', ')} cannot be used at the moment because Dicker's subscription details endpoint is failing. Call dickerdata_get_subscription_renewal with tenantId only to list all of the customer's subscriptions, then filter the result.`
          );
        }
        return textResult(await getSubscriptionRenewalDetail(creds!, { tenantId, subscriptionId, orderId }));
      }
      case 'dickerdata_get_subscription_renewal': {
        const tenantId = tenantIdArg(args);
        return textResult(
          await getSubscriptionRenewalDetail(creds!, {
            tenantId,
            subscriptionId: optionalId(args, 'subscriptionId'),
            orderId: optionalId(args, 'orderId'),
          })
        );
      }
      case 'dickerdata_get_customer_entitlements':
        return textResult(await getCustomerEntitlements(creds!, tenantIdArg(args)));
      case 'dickerdata_list_annuity':
        return errorResult(ANNUITY_UNAVAILABLE);
      case 'dickerdata_csp_invoice_report': {
        const [invoiceStartDate, invoiceEndDate] = dateRange(args, 'invoiceStartDate', 'invoiceEndDate');
        return textResult(await getCspInvoiceReport(creds!, { invoiceStartDate, invoiceEndDate }));
      }
      default:
        return errorResult(`Unknown subscription tool: ${name}`);
    }
  } catch (err) {
    return errorResult((err as Error).message);
  }
}
