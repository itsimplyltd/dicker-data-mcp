import { Server, type CallToolResult, type ListToolsResult, type McpServerFactory } from '@modelcontextprotocol/server';
import { buildToolSurface, WRITE_TOOL_NAMES } from './tools/index.js';
import { getEnvCredentials } from './client.js';
import {
  callerFromHeaders,
  credentialsFromHeaders,
  currentS2sVersion,
  ordersConfigured,
  ordersFlagEnabled,
  parseTier,
  writeToolsAllowed,
  type AuthMode,
} from './context.js';
import { logger } from './utils/logger.js';
import { toolInputTooLarge, toolInputTooLargeResult } from './input-limits.js';
import { wrapToolResult } from './untrusted.js';
import type { DickerDataCredentials } from './types.js';
import type { ToolSurface } from './tools/index.js';

export const SERVER_NAME = 'dicker-data-mcp';
export const SERVER_VERSION = '0.1.0';

/** Build one MCP Server around one request's tool surface. Wraps every result as untrusted data. */
export function createServer(surface: ToolSurface, caller?: string): Server {
  const server = new Server({ name: SERVER_NAME, version: SERVER_VERSION }, { capabilities: { tools: {} } });

  // The registered tool types declare inputSchema.type as a plain string.
  server.setRequestHandler('tools/list', async () => ({ tools: surface.tools }) as ListToolsResult);

  server.setRequestHandler('tools/call', async (request) => {
    const { name, arguments: args } = request.params;
    let result: CallToolResult;
    if (toolInputTooLarge(args)) {
      result = toolInputTooLargeResult() as CallToolResult;
    } else {
      try {
        if (WRITE_TOOL_NAMES.has(name) && surface.tools.some((t) => t.name === name)) logger.info('Write tool called', { tool: name, caller });
        result = (await surface.call(name, (args || {}) as Record<string, unknown>)) as CallToolResult;
      } catch (error) {
        logger.error('Tool call failed', { tool: name, error: (error as Error).message });
        result = {
          content: [{ type: 'text' as const, text: `Error: ${(error as Error).message}` }],
          isError: true,
        };
      }
    }
    return wrapToolResult(name, result);
  });

  return server;
}

/**
 * The one server factory behind both entries (createMcpHandler for HTTP,
 * serveStdio for stdio), called once per request on both protocol eras so no
 * server instance outlives its request.
 *
 * gateway: everything comes from the request. The factory THROWS if the
 * request info or either credential header is missing, and never reads the
 * process environment for credentials. The tier counts only when the request
 * verified as S2S v3 (the verified version reaches here through
 * AsyncLocalStorage); otherwise it is read.
 * env / stdio: single-tenant, credentials from DICKERDATA_ACCOUNT_CODE and
 * DICKERDATA_ACCESS_TOKEN.
 */
export function createRequestFactory(mode: AuthMode): McpServerFactory {
  return (ctx) => {
    let creds: DickerDataCredentials | null;
    let tier: 'read' | 'write' = 'read';
    let caller: string | undefined;

    if (mode === 'gateway') {
      if (!ctx.requestInfo) throw new Error('gateway mode: request info is missing');
      const headers = ctx.requestInfo.headers;
      creds = credentialsFromHeaders(headers);
      if (!creds) throw new Error('gateway mode: Dicker Data credential headers are missing');
      if (currentS2sVersion() === 3) {
        tier = parseTier(headers);
        caller = callerFromHeaders(headers);
      }
    } else {
      creds = getEnvCredentials();
      // Over HTTP in env mode the tier still counts only on a verified S2S v3 request.
      if (mode === 'env' && ctx.requestInfo && currentS2sVersion() === 3) {
        tier = parseTier(ctx.requestInfo.headers);
        caller = callerFromHeaders(ctx.requestInfo.headers);
      }
    }

    const writeEnabled = writeToolsAllowed({ mode, tier, s2sVersion: currentS2sVersion() });
    return createServer(buildToolSurface({ creds, writeEnabled }), caller);
  };
}

/** For the boot log. */
export function describeWritePolicy(mode: AuthMode): string {
  if (!ordersFlagEnabled()) return 'order placement DISABLED (DICKER_ENABLE_ORDERS is not true)';
  if (!ordersConfigured()) {
    return 'order placement DISABLED (DICKER_ENABLE_ORDERS is true but DICKER_MAX_ORDER_VALUE is not set to a positive number)';
  }
  return mode === 'stdio'
    ? 'order placement ENABLED (stdio, single-tenant)'
    : 'order placement ENABLED for S2S v3 write-tier callers only';
}
