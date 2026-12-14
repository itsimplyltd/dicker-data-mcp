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

export const ORDER_TOOLS: Tool[] = [
  {
    name: 'dickerdata_create_order',
    description:
      'Place a new purchase order with Dicker Data, charged to the account the access token belongs to. customerPORef (sent as Header.OrderNumber), deliveryContact (phone and email) and partShipped are required. Attention and deliveryAddress are required unless shippingMethod is "Collect". Vendor items (e.g. Microsoft, Adobe) may need enduserFields; get the required fields from Dicker\'s GetOrderTemplate. Test against the staging host (DICKERDATA_ENVIRONMENT=staging) first.',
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
          description: 'Products to order.',
          items: {
            type: 'object',
            properties: {
              partNumber: { type: 'string', description: 'Dicker Data product/part number.' },
              quantity: { type: 'number', description: 'Quantity to order.' },
              unitPrice: { type: 'string', description: 'Optional price; omit to use the system price.' },
              serialNumbers: { type: 'array', items: { type: 'string' }, description: 'Optional serial numbers.' },
              enduserFields: { type: 'object', description: 'Vendor-specific end-user fields (see GetOrderTemplate).' },
            },
            required: ['partNumber', 'quantity'],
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
  unitPrice?: string;
  serialNumbers?: string[];
  enduserFields?: Record<string, unknown>;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

/**
 * Maps tool arguments to Dicker's OrderIn shape (Header / Delivery / Items[].Product)
 * and enforces the fields Dicker documents as mandatory. Returns an error message
 * string instead of an order when something required is missing.
 */
export function buildCreateOrder(args: Record<string, unknown>): CreateOrderInput | string {
  const items = args.items as OrderToolItem[] | undefined;
  if (!Array.isArray(items) || items.length === 0) {
    return 'items must be a non-empty array of { partNumber, quantity }.';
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
