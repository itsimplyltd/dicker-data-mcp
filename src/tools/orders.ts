import type { Tool } from '@modelcontextprotocol/server';
import {
  createOrder,
  getConsignmentStatus,
  getOrderDetails,
  getOrderDetailsList,
  getOrderSerials,
} from '../client.js';
import type { DickerDataCredentials } from '../types.js';
import type { CallToolResult } from './types.js';
import { errorResult, requireCredentials, textResult } from './shared.js';
import type { CreateOrderInput } from '../client.js';
import { orderLimits, type OrderLimits } from '../context.js';

export const ORDER_TOOLS: Tool[] = [
  {
    name: 'dickerdata_create_order',
    description:
      'Place a new purchase order with Dicker Data, charged to the account the access token belongs to. customerPORef (sent as Header.OrderNumber), deliveryContact (phone and email) and partShipped are required. Attention and deliveryAddress are required unless shippingMethod is "Collect". Vendor items (e.g. Microsoft, Adobe) may need enduserFields; get the required fields from Dicker\'s GetOrderTemplate. Every line needs an integer quantity of at least 1 and a numeric unitPrice, so the order value can be checked against the operator ceiling; the order is refused if it exceeds the configured line, quantity or value caps. Test against the staging host (DICKERDATA_ENVIRONMENT=staging) first.',
    inputSchema: {
      type: 'object',
      properties: {
        customerPORef: { type: 'string', description: 'Your purchase-order reference for this order. Required; sent as Header.OrderNumber.' },
        notes: { type: 'string', description: 'Order-level notes.' },
        branchAccountCode: { type: 'string', description: 'Optional branch account code.' },
        currencyCode: { type: 'string', description: 'AUD or NZD.' },
        quoteNumber: { type: 'string', description: 'Optional Dicker Data quote number.' },
        deliveryContact: {
          type: 'object',
          description: 'Delivery contact. phone and email are required.',
          properties: {
            phone: { type: 'string' },
            email: { type: 'string' },
            firstName: { type: 'string' },
            lastName: { type: 'string' },
            mobile: { type: 'string' },
          },
          required: ['phone', 'email'],
        },
        deliveryAttention: { type: 'string', description: 'Attention line for delivery. Required unless shippingMethod is Collect.' },
        shippingMethod: { type: 'string', description: 'Shipping method, e.g. "Collect".' },
        partShipped: { type: 'string', enum: ['Y', 'N'], description: 'Y to allow part shipments, N to hold for a complete order. Required.' },
        deliveryAddress: {
          type: 'object',
          description: 'Delivery address. Required unless shippingMethod is Collect.',
          properties: {
            companyName: { type: 'string' },
            address01: { type: 'string' },
            address02: { type: 'string' },
            suburb: { type: 'string' },
            state: { type: 'string' },
            postcode: { type: 'string' },
            country: { type: 'string' },
          },
        },
        items: {
          type: 'array',
          description: 'Products to order. At least one line; capped (DICKER_MAX_ORDER_LINES).',
          minItems: 1,
          items: {
            type: 'object',
            properties: {
              partNumber: { type: 'string', description: 'Dicker Data product/part number.' },
              quantity: { type: 'integer', minimum: 1, description: 'Whole units to order (capped per line by DICKER_MAX_LINE_QUANTITY).' },
              unitPrice: { type: 'string', description: 'Required unit price as a plain decimal, e.g. "99.50". Used to check the order value ceiling.' },
              serialNumbers: { type: 'array', items: { type: 'string' }, description: 'Optional serial numbers.' },
              enduserFields: { type: 'object', description: 'Vendor-specific end-user fields (see GetOrderTemplate).' },
            },
            required: ['partNumber', 'quantity', 'unitPrice'],
          },
        },
      },
      required: ['customerPORef', 'deliveryContact', 'partShipped', 'items'],
    },
  },
  {
    name: 'dickerdata_get_order_details',
    description: 'Get details for a single Dicker Data order by order number, account code, or your PO reference.',
    inputSchema: {
      type: 'object',
      properties: {
        orderNumber: { type: 'string' },
        accountCode: { type: 'string' },
        customerPORef: { type: 'string' },
      },
    },
  },
  {
    name: 'dickerdata_list_orders',
    description:
      'List Dicker Data orders matching an account code, order number, backorder number, or customer PO number.',
    inputSchema: {
      type: 'object',
      properties: {
        accountCode: { type: 'string' },
        orderNumber: { type: 'string' },
        backorderNumber: { type: 'string' },
        customerPONumber: { type: 'string' },
      },
    },
  },
  {
    name: 'dickerdata_get_order_serials',
    description: 'Get the shipped serial numbers for a Dicker Data order.',
    inputSchema: {
      type: 'object',
      properties: {
        orderNumber: { type: 'string' },
        orderSuffix: { type: 'string' },
      },
      required: ['orderNumber'],
    },
  },
  {
    name: 'dickerdata_get_consignment_status',
    description: 'Get shipping/tracking status for a Dicker Data consignment number.',
    inputSchema: {
      type: 'object',
      properties: {
        consignmentNumber: { type: 'string' },
      },
      required: ['consignmentNumber'],
    },
  },
];

export async function handleOrderTool(
  name: string,
  args: Record<string, unknown>,
  creds: DickerDataCredentials | null
): Promise<CallToolResult> {
  const missing = requireCredentials(creds);
  if (missing) return missing;

  try {
    if (name === 'dickerdata_create_order') {
      const built = buildCreateOrder(args);
      if (typeof built === 'string') return errorResult(built);
      const result = await createOrder(creds!, built);
      return textResult(result);
    }

    if (name === 'dickerdata_get_order_details') {
      const result = await getOrderDetails(creds!, {
        orderNumber: args.orderNumber as string | undefined,
        accountCode: args.accountCode as string | undefined,
        customerPORef: args.customerPORef as string | undefined,
      });
      return textResult(result);
    }

    if (name === 'dickerdata_list_orders') {
      const result = await getOrderDetailsList(creds!, {
        accountCode: args.accountCode as string | undefined,
        orderNumber: args.orderNumber as string | undefined,
        backorderNumber: args.backorderNumber as string | undefined,
        customerPONumber: args.customerPONumber as string | undefined,
      });
      return textResult(result);
    }

    if (name === 'dickerdata_get_order_serials') {
      const orderNumber = args.orderNumber as string;
      if (!orderNumber) return errorResult('orderNumber is required.');
      const result = await getOrderSerials(creds!, orderNumber, args.orderSuffix as string | undefined);
      return textResult(result);
    }

    if (name === 'dickerdata_get_consignment_status') {
      const consignmentNumber = args.consignmentNumber as string;
      if (!consignmentNumber) return errorResult('consignmentNumber is required.');
      const result = await getConsignmentStatus(creds!, consignmentNumber);
      return textResult(result);
    }

    return errorResult(`Unknown order tool: ${name}`);
  } catch (err) {
    return errorResult((err as Error).message);
  }
}

interface OrderToolItem {
  partNumber: string;
  quantity: number;
  unitPrice: string;
  serialNumbers?: string[];
  enduserFields?: Record<string, unknown>;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Plain decimal string or finite positive number, as cents; undefined if it is neither. */
function priceInCents(v: unknown): number | undefined {
  if (typeof v === 'string' && /^\d+(\.\d{1,4})?$/.test(v.trim())) {
    const n = Number(v.trim());
    return n > 0 ? Math.round(n * 100) : undefined;
  }
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return Math.round(v * 100);
  return undefined;
}

/**
 * Maps tool arguments to Dicker's OrderIn shape (Header / Delivery / Items[].Product)
 * and enforces the fields Dicker documents as mandatory, plus our own limits: strict
 * types, a capped line count, whole-number quantities within a per-line cap, a price
 * on every line, and a total within DICKER_MAX_ORDER_VALUE. Returns an error message
 * string instead of an order when anything fails, so nothing is sent to Dicker.
 */
export function buildCreateOrder(
  args: Record<string, unknown>,
  limits: OrderLimits = orderLimits()
): CreateOrderInput | string {
  if (limits.maxOrderValue === undefined) return 'Order placement is not configured: DICKER_MAX_ORDER_VALUE is not set.';
  const rawItems = args.items;
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    return 'items must be a non-empty array of { partNumber, quantity, unitPrice }.';
  }
  if (rawItems.length > limits.maxLines) {
    return `items has ${rawItems.length} lines; the maximum is ${limits.maxLines}.`;
  }
  const items: OrderToolItem[] = [];
  let totalCents = 0;
  for (const [i, raw] of rawItems.entries()) {
    const n = i + 1;
    if (!isRecord(raw)) return `items[${n}] must be an object.`;
    const partNumber = str(raw.partNumber);
    if (!partNumber) return `items[${n}].partNumber must be a non-empty string.`;
    const q = raw.quantity;
    if (typeof q !== 'number' || !Number.isInteger(q) || q < 1) return `items[${n}].quantity must be a whole number of at least 1.`;
    if (q > limits.maxLineQuantity) return `items[${n}].quantity ${q} exceeds the per-line maximum of ${limits.maxLineQuantity}.`;
    const cents = priceInCents(raw.unitPrice);
    if (cents === undefined) return `items[${n}].unitPrice is required as a positive decimal so the order value can be checked.`;
    if (raw.serialNumbers !== undefined && !(Array.isArray(raw.serialNumbers) && raw.serialNumbers.every((x) => typeof x === 'string'))) {
      return `items[${n}].serialNumbers must be an array of strings.`;
    }
    if (raw.enduserFields !== undefined && !isRecord(raw.enduserFields)) return `items[${n}].enduserFields must be an object.`;
    totalCents += cents * q;
    items.push({
      partNumber,
      quantity: q,
      unitPrice: typeof raw.unitPrice === 'string' ? raw.unitPrice.trim() : String(raw.unitPrice),
      serialNumbers: raw.serialNumbers as string[] | undefined,
      enduserFields: raw.enduserFields as Record<string, unknown> | undefined,
    });
  }
  if (totalCents > limits.maxOrderValue * 100) {
    return `Order value ${(totalCents / 100).toFixed(2)} exceeds the configured ceiling of ${limits.maxOrderValue}.`;
  }
  const orderNumber = str(args.customerPORef);
  if (!orderNumber) return 'customerPORef is required (Dicker Header.OrderNumber).';

  const contact = (args.deliveryContact ?? {}) as Record<string, unknown>;
  const phone = str(contact.phone);
  const email = str(contact.email);
  if (!phone || !email) return 'deliveryContact.phone and deliveryContact.email are required.';

  const partShipped = str(args.partShipped)?.toUpperCase();
  if (partShipped !== 'Y' && partShipped !== 'N') return 'partShipped is required and must be "Y" or "N".';

  const shippingMethod = str(args.shippingMethod);
  const collect = shippingMethod?.toLowerCase() === 'collect';
  const attention = str(args.deliveryAttention);
  const addr = args.deliveryAddress as Record<string, string> | undefined;
  if (!collect && (!attention || !addr)) {
    return 'deliveryAttention and deliveryAddress are required unless shippingMethod is "Collect".';
  }

  return {
    header: {
      OrderNumber: orderNumber,
      Notes: str(args.notes),
      BranchAccountCode: str(args.branchAccountCode),
      CurrencyCode: str(args.currencyCode),
      QuoteNumber: str(args.quoteNumber),
    },
    delivery: {
      DeliveryContact: {
        Phone: phone,
        Email: email,
        FirstName: str(contact.firstName),
        LastName: str(contact.lastName),
        Mobile: str(contact.mobile),
      },
      Attention: attention,
      DeliveryAddress: addr
        ? {
            CompanyName: addr.companyName,
            Address01: addr.address01,
            Address02: addr.address02,
            Suburb: addr.suburb,
            State: addr.state,
            Postcode: addr.postcode,
            Country: addr.country,
          }
        : undefined,
      PartShipped: partShipped,
      ShippingMethod: shippingMethod,
    },
    items: items.map((item) => ({
      Product: {
        PartNumber: item.partNumber,
        Quantity: String(item.quantity),
        UnitPrice: item.unitPrice,
        UnitOfMeasure: 'EACH',
        SerialNumbers: item.serialNumbers,
      },
      EnduserFields: item.enduserFields,
    })),
  };
}
