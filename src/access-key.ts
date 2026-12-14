import { createHash, randomUUID } from 'node:crypto';
import { logger } from './utils/logger.js';
import type { AccessKeyResponse, DickerDataCredentials } from './types.js';

/** Thrown when Dicker Data refuses the credentials or the AccessKey. Never contains the token or key. */
export class DickerDataAuthError extends Error {}

/** Thrown for any other non-2xx / unexpected vendor response. Never contains the token or key. */
export class DickerDataApiError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
  }
}

export const PRODUCTION_BASE_URL = 'https://b2b-api.dickerdata.com.au';
export const STAGING_BASE_URL = 'https://b2b-api-test.dickerdata.com.au';
export const DEFAULT_API_VERSION = '1.0';

/** Refresh an AccessKey once it is within this long of its ExpireDateTime. */
export const REFRESH_SKEW_MS = 5 * 60_000;

// Used only when ExpireDateTime is missing or carries no UTC offset. Shorter
// than the documented 1 h (sample) / 24 h (prose) lifetimes, and longer than
// REFRESH_SKEW_MS so the key is still cached rather than re-fetched per call.
const FALLBACK_TTL_MS = 15 * 60_000;

/**
 * API host. DICKERDATA_BASE_URL wins (must be https); otherwise
 * DICKERDATA_ENVIRONMENT=staging (or "test") selects the test host; otherwise
 * production. The long-lived token differs per environment, so a staging
 * token will not work against production and vice versa.
 */
export function getBaseUrl(): string {
  const override = process.env.DICKERDATA_BASE_URL?.trim();
  if (override) {
    let parsed: URL;
    try {
      parsed = new URL(override);
    } catch {
      throw new DickerDataApiError('DICKERDATA_BASE_URL is not a valid URL.');
    }
    if (parsed.protocol !== 'https:') {
      throw new DickerDataApiError('DICKERDATA_BASE_URL must use https.');
    }
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
  }
  const env = process.env.DICKERDATA_ENVIRONMENT?.trim().toLowerCase();
  return env === 'staging' || env === 'test' ? STAGING_BASE_URL : PRODUCTION_BASE_URL;
}

/** Value of the DD-ApiVersion header. 1.0 is the only version Dicker documents. */
export function getApiVersion(): string {
  return process.env.DICKERDATA_API_VERSION?.trim() || DEFAULT_API_VERSION;
}

/** Replace every secret in `text`, longest first, so one containing another cannot leak a suffix. */
export function redact(text: string, secrets: string[]): string {
  let out = text;
  for (const secret of secrets.filter(Boolean).sort((a, b) => b.length - a.length)) {
    out = out.split(secret).join('[redacted]');
  }
  return out;
}

/** Diagnostic strings from a vendor body: top-level or nested under ResponseHeader. */
export function responseMessages(body: unknown): string[] {
  if (!body || typeof body !== 'object') return [];
  const rec = body as Record<string, unknown>;
  return [
    rec.ErrorDescription,
    rec.errorDescription,
    rec.Message,
    rec.message,
    ...responseMessages(rec.ResponseHeader),
    ...responseMessages(rec.responseHeader),
  ]
    .filter((value): value is string => typeof value === 'string' && !!value.trim())
    .map((value) => value.trim());
}

interface AccessKeyState {
  accessKey: string;
  expireAt: number; // epoch ms
}

/** ExpireDateTime looks like 2019-10-28T12:39:07.4964521+11:00; only trust it if it carries an offset. */
function parseExpiry(value: string | undefined): number {
  if (!value || !/(Z|[+-]\d{2}:?\d{2})$/i.test(value.trim())) return NaN;
  return Date.parse(value.trim());
}

/**
 * Exchange the long-lived AccountCode/AccessToken for an AccessKey via
 * POST /api/AccessKeyRequest. A non-2xx response, Status other than GRANTED,
 * or a missing AccessKey is an error that carries Dicker's Message.
 */
export async function requestAccessKey(creds: DickerDataCredentials): Promise<AccessKeyState> {
  const transactionId = randomUUID();
  const secrets = [creds.accessToken];
  const res = await fetch(`${getBaseUrl()}/api/AccessKeyRequest`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'DD-TransactionID': transactionId,
    },
    body: JSON.stringify({
      TransactionID: transactionId,
      AccessToken: creds.accessToken,
      AccountCode: creds.accountCode,
    }),
    signal: AbortSignal.timeout(10_000),
  });

  let data: AccessKeyResponse | undefined;
  try {
    data = (await res.json()) as AccessKeyResponse;
  } catch {
    data = undefined;
  }
  const message = redact(responseMessages(data)[0] ?? '', secrets);

  if (!res.ok) {
    throw new DickerDataApiError(
      `Dicker Data AccessKeyRequest failed: HTTP ${res.status}${message ? `: ${message}` : ''}`,
      res.status
    );
  }
  const status = typeof data?.Status === 'string' ? data.Status.trim() : '';
  if (!data?.AccessKey || (status && status.toUpperCase() !== 'GRANTED')) {
    throw new DickerDataAuthError(
      `Dicker Data denied the access key request (${status || 'no AccessKey returned'})${message ? `: ${message}` : ''}`
    );
  }

  const expireAt = parseExpiry(data.ExpireDateTime);
  return {
    accessKey: data.AccessKey,
    expireAt: Number.isFinite(expireAt) ? expireAt : Date.now() + FALLBACK_TTL_MS,
  };
}

// Dicker allows 1600 requests/day per partner, so keys are cached and a
// refresh is shared between concurrent callers.
const cache = new Map<string, AccessKeyState>();
const inflight = new Map<string, Promise<AccessKeyState>>();

/**
 * Cache key: environment + account code + SHA-256 of the token. The raw token
 * is never used as a key. JSON encoding stops a delimiter inside a value from
 * merging two tenants, and the base URL keeps staging and production apart.
 */
function cacheKeyFor(creds: DickerDataCredentials): string {
  const tokenHash = createHash('sha256').update(creds.accessToken).digest('hex');
  return JSON.stringify([getBaseUrl(), creds.accountCode, tokenHash]);
}

/** A valid AccessKey: cached if not within REFRESH_SKEW_MS of expiry, else fetched (one request shared by all concurrent callers). */
export async function getAccessKey(creds: DickerDataCredentials): Promise<string> {
  const key = cacheKeyFor(creds);
  const cached = cache.get(key);
  if (cached && cached.expireAt - REFRESH_SKEW_MS > Date.now()) return cached.accessKey;

  let pending = inflight.get(key);
  if (!pending) {
    pending = requestAccessKey(creds)
      .then((fresh) => {
        cache.set(key, fresh);
        return fresh;
      })
      .finally(() => inflight.delete(key));
    inflight.set(key, pending);
  }
  return (await pending).accessKey;
}

/**
 * Drop `rejectedKey` after Dicker returned 401 for it. Only evicts if that
 * key is still the cached one, so a caller that loses the race does not throw
 * away a key another caller has just refreshed.
 */
export function invalidateAccessKey(creds: DickerDataCredentials, rejectedKey: string): void {
  const key = cacheKeyFor(creds);
  if (cache.get(key)?.accessKey === rejectedKey) {
    cache.delete(key);
    logger.warn('AccessKey rejected by Dicker Data, evicted from cache');
  }
}

/** Test hook: forget every cached key and in-flight request. */
export function clearAccessKeyCache(): void {
  cache.clear();
  inflight.clear();
}
