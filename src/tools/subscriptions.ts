import type { Tool } from '@modelcontextprotocol/server';
import {
  getCspInvoiceReport,
  getCustomerEntitlements,
  getSubscriptionDetails,
  getSubscriptionRenewalDetail,
  getTenantIdByDomain,
  listAnnuity,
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
const ANNUITY_TYPE = /^[A-Za-z0-9 _-]{1,50}$/;

export class InputError extends Error {}

export function requireString(args: Record<string, unknown>, key: string): string {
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

export function dateArg(args: Record<string, unknown>, key: string): { text: string; ms: number } {
  const text = requireString(args, key);
  const m = DATE.exec(text);
  const ms = m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : NaN;
  const d = new Date(ms);
  if (!m || Number.isNaN(ms) || d.getUTCMonth() !== Number(m[2]) - 1 || d.getUTCDate() !== Number(m[3])) {
    throw new InputError(`${key} must be a real date in YYYY-MM-DD format, e.g. 2026-01-31.`);
  }
  return { text, ms };
}

export function dateRange(args: Record<string, unknown>, startKey: string, endKey: string): [string, string] {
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
      'Microsoft CSP subscription details for a tenant via POST /api/Subscriptions/GetSubscriptionDetails. Read-only. Optionally narrow by the other fields. Response shape is not documented by Dicker and is passed through.',
    inputSchema: {
      type: 'object',
      properties: {
        tenantId: tenantIdProp,
        subscriptionId: { type: 'string' },
        subscriptionReference: { type: 'string' },
        stockCode: { type: 'string', description: 'Dicker stock code / part number of the subscription.' },
        subscriptionType: { type: 'string' },
        orderId: { type: 'string' },
      },
      required: ['tenantId'],
    },
  },
  {
    name: 'dickerdata_get_subscription_renewal',
    description:
      'Renewal detail for a Microsoft CSP subscription via POST /api/Microsoft/GetSubscriptionRenewalDetail. Read-only; it does not schedule or change a renewal. Giving only tenantId lists all of that customer\'s subscriptions (verified on production); subscriptionId and orderId narrow it. Response shape is not documented by Dicker and is passed through.',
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
    description: `List annuity (recurring billing) lines via POST /api/GetAnnuityList. Read-only. The billing-date range is at most ${MAX_RANGE_DAYS} days. Dicker does not document the allowed annuityType values.`,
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
        return textResult(
          await getSubscriptionDetails(creds!, {
            tenantId,
            subscriptionId: optionalId(args, 'subscriptionId'),
            subscriptionReference: optionalId(args, 'subscriptionReference'),
            stockCode: optionalId(args, 'stockCode'),
            subscriptionType: optionalId(args, 'subscriptionType'),
            orderId: optionalId(args, 'orderId'),
          })
        );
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
      case 'dickerdata_list_annuity': {
        const annuityType = requireString(args, 'annuityType');
        if (!ANNUITY_TYPE.test(annuityType)) {
          return errorResult('annuityType must be 1 to 50 letters, digits, spaces, hyphens or underscores.');
        }
        const [startBillingDate, endBillingDate] = dateRange(args, 'startBillingDate', 'endBillingDate');
        return textResult(await listAnnuity(creds!, { annuityType, startBillingDate, endBillingDate }));
      }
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
