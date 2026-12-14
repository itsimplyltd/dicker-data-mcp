import { AsyncLocalStorage } from 'node:async_hooks';
import type { DickerDataCredentials } from './types.js';

/**
 * Header contract with the gateway (cred-router). All of these arrive on every
 * /mcp request and, on an S2S v3 request, are covered by the signature
 * (REQUIRE_SIGNED_HEADERS below makes an unsigned copy a refusal).
 */
export const ACCOUNT_CODE_HEADER = 'x-dickerdata-account-code';
export const ACCESS_TOKEN_HEADER = 'x-dickerdata-access-token';
/** Caller's access tier. Only the exact value `write` is write. */
export const TIER_HEADER = 'x-mcp-tier';
/** Caller's UPN, percent-encoded. Used for the audit log only. */
export const USER_HEADER = 'x-mcp-user';

export const REQUIRE_SIGNED_HEADERS = [ACCOUNT_CODE_HEADER, ACCESS_TOKEN_HEADER, TIER_HEADER, USER_HEADER];

export type CallerTier = 'read' | 'write';

/** How credentials and the tier are sourced. `gateway` is the default for HTTP. */
export type AuthMode = 'gateway' | 'env' | 'stdio';

/**
 * S2S version the current HTTP request verified as. Set per request around the
 * handler call (AsyncLocalStorage); absent or anything other than 3 means the
 * request is not trusted to carry a tier or caller identity.
 */
const s2sVersionStore = new AsyncLocalStorage<number>();

export function runWithS2sVersion<T>(version: number, fn: () => T): T {
  return s2sVersionStore.run(version, fn);
}

export function currentS2sVersion(): number | undefined {
  return s2sVersionStore.getStore();
}

export type HeaderSource = Headers | Record<string, string | string[] | undefined>;

/** First non-empty value of a header, trimmed. Repeated headers (Node joins them with ", ") are returned as sent. */
export function getHeader(headers: HeaderSource, name: string): string | undefined {
  let raw: string | string[] | null | undefined;
  if (typeof (headers as Headers).get === 'function') raw = (headers as Headers).get(name);
  else raw = (headers as Record<string, string | string[] | undefined>)[name];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Credentials from the request headers, or null if either is missing. Never reads the environment. */
export function credentialsFromHeaders(headers: HeaderSource): DickerDataCredentials | null {
  const accountCode = getHeader(headers, ACCOUNT_CODE_HEADER);
  const accessToken = getHeader(headers, ACCESS_TOKEN_HEADER);
  return accountCode && accessToken ? { accountCode, accessToken } : null;
}

/** Fails closed: only the exact string `write` is write. */
export function parseTier(headers: HeaderSource): CallerTier {
  return getHeader(headers, TIER_HEADER) === 'write' ? 'write' : 'read';
}

/** Percent-decoded caller UPN for logging, or undefined. */
export function callerFromHeaders(headers: HeaderSource): string | undefined {
  const raw = getHeader(headers, USER_HEADER);
  if (!raw) return undefined;
  try {
    return decodeURIComponent(raw).slice(0, 256);
  } catch {
    return undefined;
  }
}

/** DICKER_ENABLE_ORDERS=true (case-insensitive, trimmed) is the operator switch for order placement. */
export function ordersFlagEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.DICKER_ENABLE_ORDERS ?? '').trim().toLowerCase() === 'true';
}

/** Conservative defaults for order placement; both are configurable. */
export const DEFAULT_MAX_ORDER_LINES = 20;
export const DEFAULT_MAX_LINE_QUANTITY = 50;

export interface OrderLimits {
  maxLines: number;
  maxLineQuantity: number;
  /** Per-order value ceiling (DICKER_MAX_ORDER_VALUE). Undefined means not configured. */
  maxOrderValue?: number;
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number((raw ?? '').trim());
  return Number.isInteger(n) && n >= 1 ? n : fallback;
}

/** Order caps from the environment. An invalid or non-positive value counts as unset / the default. */
export function orderLimits(env: NodeJS.ProcessEnv = process.env): OrderLimits {
  const rawMax = (env.DICKER_MAX_ORDER_VALUE ?? '').trim();
  const max = /^\d+(\.\d+)?$/.test(rawMax) ? Number(rawMax) : NaN;
  return {
    maxLines: positiveInt(env.DICKER_MAX_ORDER_LINES, DEFAULT_MAX_ORDER_LINES),
    maxLineQuantity: positiveInt(env.DICKER_MAX_LINE_QUANTITY, DEFAULT_MAX_LINE_QUANTITY),
    maxOrderValue: Number.isFinite(max) && max > 0 ? max : undefined,
  };
}

/** Flag on AND a value ceiling configured. Without the ceiling the tool is never registered. */
export function ordersConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return ordersFlagEnabled(env) && orderLimits(env).maxOrderValue !== undefined;
}

/**
 * Whether this request may see and call the write tools.
 *
 *  - DICKER_ENABLE_ORDERS=true and DICKER_MAX_ORDER_VALUE set, in every mode.
 *  - Over HTTP (gateway or env mode) the request must also have verified as S2S
 *    v3 AND carry tier `write` on its signed headers. Anything else is read.
 *  - stdio is a single-tenant process the operator started themselves, so the
 *    configuration alone decides.
 */
export function writeToolsAllowed(args: {
  mode: AuthMode;
  tier: CallerTier;
  s2sVersion: number | undefined;
  env?: NodeJS.ProcessEnv;
}): boolean {
  if (!ordersConfigured(args.env)) return false;
  if (args.mode === 'stdio') return true;
  return args.s2sVersion === 3 && args.tier === 'write';
}

/** HTTP defaults to gateway: only an explicit AUTH_MODE=env opts out. */
export function httpAuthMode(env: NodeJS.ProcessEnv = process.env): AuthMode {
  return (env.AUTH_MODE ?? '').trim().toLowerCase() === 'env' ? 'env' : 'gateway';
}
