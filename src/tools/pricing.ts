import type { Tool } from '@modelcontextprotocol/server';
import { getPrice, getPricing, MAX_GET_PRICE_PRODUCTS } from '../client.js';
import type { DickerDataCredentials } from '../types.js';
import type { CallToolResult } from './types.js';
import { errorResult, requireCredentials, textResult } from './shared.js';

export const PRICING_TOOLS: Tool[] = [
  {
    name: 'dickerdata_get_pricing',
    description:
      'Look up Dicker Data PricingRequest price-list (datafeed) pricing and stock-on-hand for one or more product codes. UnitPrice and SOH come from Dicker\'s PricingRequest feed and may lag your live account price and stock; dimensions may be null.',
    inputSchema: {
      type: 'object',
      properties: {
        productCodes: {
          type: 'array',
          items: { type: 'string' },
          description: 'One or more Dicker Data product/part numbers to look up price-list pricing and stock for.',
        },
      },
      required: ['productCodes'],
    },
  },
  {
    name: 'dickerdata_get_price',
    description:
      'Live Dicker Data price and stock for your account, via POST /api/Dickerdata/GetPrice. Pass productCodes (up to 500 part numbers per call; more is rejected, not split, because Dicker allows only 1600 requests a day) or a single productCode. Unlike dickerdata_get_pricing (price-list feed that may lag), this is the current account price and stock.',
    inputSchema: {
      type: 'object',
      properties: {
        productCodes: {
          type: 'array',
          items: { type: 'string' },
          maxItems: MAX_GET_PRICE_PRODUCTS,
          description: 'Dicker Data part numbers to price (1 to 500).',
        },
        productCode: { type: 'string', description: 'A single part number. Alternative to productCodes.' },
      },
    },
  },
];

export async function handlePricingTool(
  name: string,
  args: Record<string, unknown>,
  creds: DickerDataCredentials | null
): Promise<CallToolResult> {
  const missing = requireCredentials(creds);
  if (missing) return missing;

  try {
    if (name === 'dickerdata_get_pricing') {
      const productCodes = args.productCodes as string[];
      if (!Array.isArray(productCodes) || productCodes.length === 0) {
        return errorResult('productCodes must be a non-empty array of product codes.');
      }
      const result = await getPricing(creds!, productCodes);
      return textResult(result);
    }

    if (name === 'dickerdata_get_price') {
      const codes: unknown[] = Array.isArray(args.productCodes)
        ? args.productCodes
        : typeof args.productCode === 'string' && args.productCode ? [args.productCode] : [];
      if (codes.length === 0) return errorResult('productCodes (or productCode) is required: at least one part number.');
      if (codes.length > MAX_GET_PRICE_PRODUCTS) {
        return errorResult(
          `Too many part numbers: ${codes.length}. dickerdata_get_price accepts at most ${MAX_GET_PRICE_PRODUCTS} per call; split the list and call again.`
        );
      }
      if (codes.some((c) => typeof c !== 'string' || !c.trim())) {
        return errorResult('Every part number must be a non-empty string.');
      }
      const result = await getPrice(creds!, (codes as string[]).map((c) => c.trim()));
      return textResult(result);
    }

    return errorResult(`Unknown pricing tool: ${name}`);
  } catch (err) {
    return errorResult((err as Error).message);
  }
}
