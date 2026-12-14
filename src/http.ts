import { createServer as createHttpServer, type IncomingMessage, type ServerResponse, type Server as HttpServer } from 'node:http';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createRequestFactory, describeWritePolicy } from './server.js';
import { logger } from './utils/logger.js';
import { MAX_REQUEST_BODY_BYTES } from './input-limits.js';
import {
  NonceCache,
  ReportRateLimiter,
  assertRequireSignedHeaders,
  effectiveMinVersion,
  handleGatewayRequest,
  type GatewayOptions,
} from './itsl/s2s-v3.js';
import { REQUIRE_SIGNED_HEADERS, credentialsFromHeaders, httpAuthMode, ordersFlagEnabled, runWithS2sVersion } from './context.js';

/** Audience the gateway signs for this backend (its S2S vendor id). */
export const S2S_AUDIENCE = 'dickerdata';
/**
 * Fixed in code: this server has never shipped a legacy (v1/v2) S2S header, so
 * only v3 is accepted. ITSL_S2S_MIN_VERSION can only raise this, never lower it.
 */
export const S2S_FLOOR = 3;
const MIN_S2S_SECRET_LENGTH = 32;

// Gateway service-to-service auth (S2S v3). HTTP startup fails
// closed: an empty CONDUIT_S2S_SECRET, or a known placeholder, refuses to
// boot unless MCP_ALLOW_INSECURE_DEV=1 (placeholders never qualify). That
// bypass skips X-Gateway-S2S and binds 127.0.0.1 only. A configured secret
// is always enforced and still honors MCP_HTTP_HOST (default 0.0.0.0) so
// container deploys keep their existing bind. The secret value is never logged.
// See src/itsl/s2s-v3.ts.

/** Public example values. A copied placeholder must not verify as a real secret. */
const KNOWN_PLACEHOLDER_SECRETS = new Set([
  'replace-with-a-real-secret',
  'your-s2s-secret',
  'your-secret',
  'changeme',
  'change-me',
  'placeholder',
  'secret',
  'example',
  'replace-me',
  's2s-secret',
]);

const LOOPBACK_HOST = '127.0.0.1';

const MISSING_S2S_SECRET_ERROR =
  'Refusing to start HTTP transport: CONDUIT_S2S_SECRET is empty. ' +
  'Set CONDUIT_S2S_SECRET to the gateway-provisioned secret (openssl rand -hex 32), ' +
  'or set MCP_ALLOW_INSECURE_DEV=1 for local development only.';

const PLACEHOLDER_S2S_SECRET_ERROR =
  'Refusing to start HTTP transport: CONDUIT_S2S_SECRET is a known placeholder. ' +
  'Generate a secret with `openssl rand -hex 32` and set CONDUIT_S2S_SECRET to that value. ' +
  'MCP_ALLOW_INSECURE_DEV does not bypass a placeholder secret.';

const SHORT_S2S_SECRET_ERROR =
  `Refusing to start HTTP transport: CONDUIT_S2S_SECRET is shorter than ${MIN_S2S_SECRET_LENGTH} characters. ` +
  'Generate one with `openssl rand -hex 32`.';

const INSECURE_DEV_WARNING =
  'SECURITY WARNING: CONDUIT_S2S_SECRET is empty and MCP_ALLOW_INSECURE_DEV=1. ' +
  'HTTP /mcp is not enforcing X-Gateway-S2S and is limited to loopback (127.0.0.1). ' +
  'Do not use this outside local development.';

const GATEWAY_CREDENTIALS_UNAUTHORIZED = {
  error:
    'Unauthorized: missing required gateway credential headers x-dickerdata-account-code and x-dickerdata-access-token',
};

function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[(.+)\]$/, '$1');
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1';
}

/**
 * MCP_ALLOW_INSECURE_DEV=1 skips S2S, so it is refused outright (whether or not a
 * secret is set) when the process looks like a real deployment: gateway mode (the
 * HTTP default), NODE_ENV=production, or order placement enabled.
 */
export function insecureDevConflicts(env: NodeJS.ProcessEnv = process.env): string[] {
  if (env.MCP_ALLOW_INSECURE_DEV === undefined || env.MCP_ALLOW_INSECURE_DEV === '') return [];
  const conflicts: string[] = [];
  if (httpAuthMode(env) === 'gateway') conflicts.push('AUTH_MODE is gateway (the default; set AUTH_MODE=env for local use)');
  if ((env.NODE_ENV ?? '').trim().toLowerCase() === 'production') conflicts.push('NODE_ENV=production');
  if (ordersFlagEnabled(env)) conflicts.push('DICKER_ENABLE_ORDERS=true');
  return conflicts;
}

function refuseUnsafeInsecureDev(): void {
  const conflicts = insecureDevConflicts();
  if (conflicts.length === 0) return;
  logger.error(
    'Refusing to start HTTP transport: MCP_ALLOW_INSECURE_DEV skips S2S verification and cannot be combined with: ' +
      conflicts.join('; ') + '.'
  );
  process.exit(1);
}

/**
 * Secret for X-Gateway-S2S on /mcp. Read at HTTP startup, not module load.
 * Empty is fail-closed unless MCP_ALLOW_INSECURE_DEV=1. A known placeholder
 * always refuses, including when the dev flag is set. The secret is never logged.
 */
function resolveS2sSecret(): string {
  refuseUnsafeInsecureDev();
  const secret = (process.env.CONDUIT_S2S_SECRET ?? '').trim();
  if (secret && KNOWN_PLACEHOLDER_SECRETS.has(secret.toLowerCase())) {
    logger.error(PLACEHOLDER_S2S_SECRET_ERROR);
    process.exit(1);
  }
  if (secret) {
    if (secret.length < MIN_S2S_SECRET_LENGTH) {
      logger.error(SHORT_S2S_SECRET_ERROR);
      process.exit(1);
    }
    return secret;
  }

  if (process.env.MCP_ALLOW_INSECURE_DEV === '1') {
    // error level so LOG_LEVEL=warn|error cannot hide the bypass.
    logger.error(INSECURE_DEV_WARNING);
    return '';
  }

  logger.error(MISSING_S2S_SECRET_ERROR);
  process.exit(1);
}

/**
 * No secret (insecure-dev only) always binds 127.0.0.1. A non-loopback
 * MCP_HTTP_HOST is overridden and logged. A configured secret honors
 * MCP_HTTP_HOST, defaulting to 0.0.0.0 so container deploys stay unchanged.
 */
function resolveListenHost(s2sSecret: string): string {
  const configured = (process.env.MCP_HTTP_HOST ?? '').trim();
  if (s2sSecret) return configured || '0.0.0.0';

  if (configured && !isLoopbackHost(configured)) {
    logger.error(
      `WARNING: MCP_HTTP_HOST=${configured} is not a loopback address. ` +
        'MCP_ALLOW_INSECURE_DEV=1 without CONDUIT_S2S_SECRET cannot listen there. ' +
        `Binding ${LOOPBACK_HOST} only.`,
    );
  }
  return LOOPBACK_HOST;
}

export async function startHttpServer(): Promise<HttpServer> {
  const s2sSecret = resolveS2sSecret();
  const port = parseInt(process.env.MCP_HTTP_PORT || '8080', 10);
  const host = resolveListenHost(s2sSecret);
  const mode = httpAuthMode();
  const isGatewayMode = mode === 'gateway';

  assertRequireSignedHeaders(REQUIRE_SIGNED_HEADERS);

  // One nonce cache and one set of limiters for the life of the process.
  const shared = {
    nonceCache: new NonceCache(),
    reportLimiter: new ReportRateLimiter(),
    failureLimiter: new ReportRateLimiter(),
  };
  const gatewayLogger = {
    warn: (msg: string, meta?: Record<string, unknown>) => logger.warn(msg, meta),
    error: (msg: string, meta?: Record<string, unknown>) => logger.error(msg, meta),
    debug: (msg: string, meta?: Record<string, unknown>) => logger.debug(msg, meta),
  };
  const minVersionSetting = (): number => Number(process.env.ITSL_S2S_MIN_VERSION ?? String(S2S_FLOOR));
  const effective = effectiveMinVersion(S2S_FLOOR, minVersionSetting());
  logger.info(`S2S gateway auth: effective minimum version ${effective}, header rule enforced`);
  logger.info(describeWritePolicy(mode));

  // One dual-era handler for the process. 2026-07-28 traffic (server/discover and
  // the per-request envelope) is served natively; 2025-era clients are served per
  // request by the stateless legacy fallback. A fresh Server is built per call, so
  // per-request credentials and tier never outlive their request.
  const mcpHandler = createMcpHandler(createRequestFactory(mode), {
    legacy: 'stateless',
    onerror: (error) => logger.error('MCP handler error', { error: error instanceof Error ? error.message : String(error) }),
  });
  const nodeMcpHandler = toNodeHandler(mcpHandler, {
    onerror: (error) => logger.error('MCP node adapter error', { error: error instanceof Error ? error.message : String(error) }),
  });

  const httpServer = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    // A target that cannot be parsed (e.g. "//") must answer 400, never throw out of
    // the listener. After that the raw target is compared as-is: S2S v3 binds it, so
    // "/mcp?x" is not /mcp.
    try {
      new URL(req.url || '/', 'http://localhost');
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Bad request' }));
      return;
    }
    const target = req.url || '/';

    if (target === '/health') {
      // /health is container LIVENESS, not credential-readiness. In gateway mode,
      // credentials arrive per request on headers, not at startup. Do not read
      // vendor credentials here: a probe has none, and reporting process-env
      // credentials would leak whether they are set.
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: 'ok',
          transport: 'http',
          mode: isGatewayMode ? 'gateway' : 'standalone',
          timestamp: new Date().toISOString(),
        })
      );
      return;
    }

    if (target !== '/mcp') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found', endpoints: ['/mcp', '/health'] }));
      return;
    }

    const opts: GatewayOptions = {
      secret: s2sSecret,
      aud: S2S_AUDIENCE,
      floor: S2S_FLOOR,
      minVersion: minVersionSetting(),
      requireSignedHeaders: REQUIRE_SIGNED_HEADERS,
      bodyLimitBytes: MAX_REQUEST_BODY_BYTES,
      // Empty secret is only reachable with MCP_ALLOW_INSECURE_DEV=1; startup refuses otherwise.
      allowUnauthenticated: s2sSecret === '',
      logger: gatewayLogger,
      ...shared,
    };

    void handleGatewayRequest(req, res, opts, ({ parsedBody, version }) => {
      // Gateway mode: credentials must arrive on every request. Reject explicitly
      // rather than falling through to DICKERDATA_* in the process environment,
      // which is not request-scoped (CWE-306). The factory checks again and throws.
      if (isGatewayMode && !credentialsFromHeaders(req.headers)) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(GATEWAY_CREDENTIALS_UNAUTHORIZED));
        return;
      }
      // The body was consumed to verify the signature, so hand the parsed JSON to
      // the adapter instead of letting it read the stream again. The verified S2S
      // version is carried to the factory in AsyncLocalStorage for this call only.
      return runWithS2sVersion(version, () =>
        nodeMcpHandler(req as unknown as Parameters<typeof nodeMcpHandler>[0], res, parsedBody).catch((err) => {
          logger.error('MCP transport error', { error: err instanceof Error ? err.message : String(err) });
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null }));
          }
        })
      );
    });
  });

  httpServer.on('close', () => {
    void mcpHandler.close();
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, host, () => {
      logger.info(`HTTP streaming server listening on ${host}:${port}`);
      resolve();
    });
  });

  return httpServer;
}

// Entry point. Vitest imports this module to call startHttpServer; skip the
// CLI entrypoint there. `node dist/http.js` still starts HTTP or falls
// through to stdio.
if (process.env.VITEST !== 'true') {
  if (process.env.MCP_TRANSPORT === 'http') {
    startHttpServer().catch((error) => {
      logger.error('Fatal startup error', {
        error: error instanceof Error ? error.message : String(error),
      });
      process.exit(1);
    });
  } else {
    await import('./index.js');
  }
}
