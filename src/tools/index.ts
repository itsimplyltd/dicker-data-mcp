import type { Tool } from '@modelcontextprotocol/server';
import { ACCOUNT_TOOLS, handleAccountTool } from './account.js';
import { ADOBE_TOOLS, handleAdobeTool } from './adobe.js';
import { ORDER_TOOLS, handleOrderTool } from './orders.js';
import { PRICING_TOOLS, handlePricingTool } from './pricing.js';
import { SUBSCRIPTION_TOOLS, handleSubscriptionTool } from './subscriptions.js';
import { errorResult } from './shared.js';
import type { CallToolResult } from './types.js';
import type { DickerDataCredentials } from '../types.js';

export const ALL_TOOLS: Tool[] = [...PRICING_TOOLS, ...ORDER_TOOLS, ...ACCOUNT_TOOLS, ...SUBSCRIPTION_TOOLS, ...ADOBE_TOOLS];

/**
 * Tools that change state at Dicker Data. dickerdata_create_order places a real
 * purchase order that is charged to the account. These are never registered
 * unless the request is allowed to write (see context.ts, writeToolsAllowed).
 */
export const WRITE_TOOL_NAMES: ReadonlySet<string> = new Set(['dickerdata_create_order']);

const PRICING_NAMES = new Set(PRICING_TOOLS.map((t) => t.name));
const ORDER_NAMES = new Set(ORDER_TOOLS.map((t) => t.name));
const ACCOUNT_NAMES = new Set(ACCOUNT_TOOLS.map((t) => t.name));
const SUBSCRIPTION_NAMES = new Set(SUBSCRIPTION_TOOLS.map((t) => t.name));
const ADOBE_NAMES = new Set(ADOBE_TOOLS.map((t) => t.name));

/** The tools one request can see and call. Built per request, never shared. */
export interface ToolSurface {
  tools: Tool[];
  call(name: string, args: Record<string, unknown>): Promise<CallToolResult>;
}

export interface ToolSurfaceOptions {
  creds: DickerDataCredentials | null;
  /** Register the write tools. Decided by the caller from the flag, mode and verified S2S facts. */
  writeEnabled: boolean;
}

/**
 * One request's tool surface. A write tool that is not enabled is absent from
 * the list AND refused by call(), so it cannot be invoked by guessing its name.
 */
export function buildToolSurface({ creds, writeEnabled }: ToolSurfaceOptions): ToolSurface {
  const tools = ALL_TOOLS.filter((t) => writeEnabled || !WRITE_TOOL_NAMES.has(t.name));
  const registered = new Set(tools.map((t) => t.name));

  return {
    tools,
    async call(name, args) {
      if (!registered.has(name)) return errorResult(`Unknown tool: ${name}`);
      if (PRICING_NAMES.has(name)) return handlePricingTool(name, args, creds);
      if (ORDER_NAMES.has(name)) return handleOrderTool(name, args, creds);
      if (ACCOUNT_NAMES.has(name)) return handleAccountTool(name, args, creds);
      if (SUBSCRIPTION_NAMES.has(name)) return handleSubscriptionTool(name, args, creds);
      if (ADOBE_NAMES.has(name)) return handleAdobeTool(name, args, creds);
      return errorResult(`Unknown tool: ${name}`);
    },
  };
}
