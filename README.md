# Dicker Data MCP Server

MCP server for [Dicker Data](https://www.dickerdata.com.au/)'s B2B partner/reseller REST API - pricing and stock lookup, order placement and tracking, and invoices, for AI assistants and the WYRE Conduit gateway.

## Authentication

Dicker Data does not offer self-serve API signup. Request access from `integration.support@dickerdata.com.au` or `services.sales@dickerdata.com.au` to receive a long-lived `AccountCode` + `AccessToken` pair.

### How a call is authenticated

1. The long-lived `AccessToken` and `AccountCode` are exchanged for an AccessKey with `POST {base}/api/AccessKeyRequest` (body `{TransactionID, AccessToken, AccountCode}`; response `{AccessKey, ExpireDateTime, Status: GRANTED|DENIED, Message}`).
2. Every API call then sends `Authorization: Bearer <AccessKey>`, a unique `DD-TransactionID`, `DD-ApiVersion` (default `1.0`, the only documented value), and JSON `Content-Type`/`Accept`. The token and key are never put in URLs or bodies.

The AccessKey is cached in memory per account code and SHA-256 of the token (the raw token is never a cache key), for as long as `ExpireDateTime` says (it carries an AEST offset; Dicker's docs say 24 hours but their sample shows 1 hour, so the response is trusted). It is refreshed when within 5 minutes of expiry, and concurrent callers share a single in-flight key request. If Dicker answers an API call with 401, the key is dropped, a new one fetched and the call retried once. A DENIED or failed exchange becomes a tool error carrying Dicker's `Message`, never the token.

**Rate limit:** Dicker allows 1600 requests per day per partner (2/second, 20/minute, 180/hour). Key requests count, which is why keys are cached. Your account manager can raise the limit.

**Hosts:** production is `https://b2b-api.dickerdata.com.au` (default) and staging is `https://b2b-api-test.dickerdata.com.au`. Set `DICKERDATA_ENVIRONMENT=staging` to select staging, or `DICKERDATA_BASE_URL` (https only) to point anywhere else. Dicker issues separate production and test tokens, so the token must match the host. Use staging to try `dickerdata_create_order` without placing a real order. These are process settings, not per-request, so in gateway mode they apply to every tenant of that process.

## Configuration

Copy [`.env.example`](.env.example) and set the variables below.

| Variable | Required | Description |
|---|---|---|
| `DICKERDATA_ACCOUNT_CODE` | For stdio and `AUTH_MODE=env` | Long-lived account code issued by Dicker Data. Gateway mode does not read this. |
| `DICKERDATA_ACCESS_TOKEN` | For stdio and `AUTH_MODE=env` | Long-lived access token issued by Dicker Data. Gateway mode does not read this. |
| `DICKERDATA_ENVIRONMENT` | No | `production` (default) or `staging`. Selects the API host. |
| `DICKERDATA_BASE_URL` | No | Full API base URL (https). Overrides `DICKERDATA_ENVIRONMENT`. |
| `DICKERDATA_API_VERSION` | No | Value of the `DD-ApiVersion` header. Defaults to `1.0`. |
| `MCP_TRANSPORT` | No | `stdio` (default) or `http`. |
| `AUTH_MODE` | No | `gateway` (Docker image and Compose default) or `env`. Gateway mode requires `X-DickerData-Account-Code` and `X-DickerData-Access-Token` on each `/mcp` request and never falls back to `DICKERDATA_*`. `env` uses those variables after S2S auth succeeds. |
| `CONDUIT_S2S_SECRET` | Yes for HTTP | Service-to-service secret. The HTTP server logs an error and exits non-zero when this is empty or a known placeholder. Compose will not start without it. Never commit a real value. |
| `MCP_ALLOW_INSECURE_DEV` | No | Set to exactly `1` only for local development to start HTTP without `CONDUIT_S2S_SECRET`. The process logs a warning, does not enforce `X-Gateway-S2S`, and binds `127.0.0.1` only. A non-loopback `MCP_HTTP_HOST` is overridden and logged. A placeholder secret still refuses to start. |
| `MCP_HTTP_HOST` | No | Bind address when a secret is configured. Unset means `0.0.0.0`. The container image sets `0.0.0.0`. Ignored in favor of `127.0.0.1` when the insecure-dev bypass is on. |
| `MCP_HTTP_PORT` | No | HTTP port. Defaults to `8080`. |
| `LOG_LEVEL` | No | `debug`, `info` (default), `warn`, or `error`. |

`/health` stays unauthenticated, does not require `X-Gateway-S2S`, and does not read vendor credentials. The stdio transport does not use `CONDUIT_S2S_SECRET`.

### HTTP authentication

With `MCP_TRANSPORT=http` and `CONDUIT_S2S_SECRET` set, every `/mcp` request must include `X-Gateway-S2S`. The value is `t=<unix seconds>,v1=<hex hmac-sha256>`. The hex digest is HMAC-SHA256 over the exact ASCII string `t=<unix seconds>` (the same prefix that appears in the header), keyed with `CONDUIT_S2S_SECRET`, encoded as 64 lowercase hex characters. The timestamp must be within 300 seconds of the server clock. A missing or invalid header returns 401. The secret is never written to logs or the response.

```
X-Gateway-S2S: t=1710000000,v1=<64 lowercase hex chars>
```

Known placeholders are rejected at startup and do not count as a configured secret: `changeme`, `change-me`, `secret`, `example`, `placeholder`, `replace-me`, `your-secret`, `your-s2s-secret`, `s2s-secret`, `replace-with-a-real-secret`. Generate a value with `openssl rand -hex 32`.

In `AUTH_MODE=gateway`, `/mcp` also requires `X-DickerData-Account-Code` and `X-DickerData-Access-Token`. Those headers are the only Dicker Data credentials for that request. A request missing either returns 401 and does not fall back to `DICKERDATA_ACCOUNT_CODE` / `DICKERDATA_ACCESS_TOKEN`.

### Request limits

- HTTP request bodies are capped at 256 KiB (262144 bytes). After the `X-Gateway-S2S` check (and, in `AUTH_MODE=gateway`, the vendor credential header check) passes, a `Content-Length` above the cap returns 413 with a JSON-RPC error; bodies without `Content-Length` are capped by the MCP SDK transport. Unauthenticated requests still get 401 first.
- `tools/call` arguments are capped at 10,000 elements (every array item and object key at any depth). Larger inputs return an `isError` tool result and are never dispatched.

These limits address CVE-2026-111768 / GHSA-46jr-4wx8-v453 (memory exhaustion during validation) and GHSA-f897-62hf-6gxq (no request body / batch cap).

## Tools

### Pricing
- `dickerdata_get_pricing` - PricingRequest price-list (datafeed) pricing + stock-on-hand for one or more product codes. May lag your live account price and stock; dimensions may be null.
- `dickerdata_get_price` - live account price and stock via `POST /api/Dickerdata/GetPrice`, for up to 500 part numbers per call (`productCodes`, or a single `productCode`). More than 500 is rejected with a tool error rather than split into several calls, because every call counts against the 1600/day limit.

### Orders
- `dickerdata_create_order` - place a purchase order, charged to the account the token belongs to. Required: `customerPORef` (sent as `Header.OrderNumber`), `deliveryContact` (`phone`, `email`), `partShipped` (`Y`/`N`), and `deliveryAttention` plus `deliveryAddress` unless `shippingMethod` is `Collect`. Optional: `currencyCode`, `branchAccountCode`, `quoteNumber`, and per item `serialNumbers` and `enduserFields` (vendor-specific; get the required set from Dicker's GetOrderTemplate).
- `dickerdata_get_order_details` - look up a single order.
- `dickerdata_list_orders` - list orders matching account code / order / backorder / PO number.
- `dickerdata_get_order_serials` - shipped serial numbers for an order.
- `dickerdata_get_consignment_status` - shipping/tracking status for a consignment.

### Account
- `dickerdata_list_invoices` - invoices within a date range.
- `dickerdata_get_invoice_details` - line-item detail for a sales order/invoice.

## Scope

This is a v1 / MVP surface covering the core distributor workflow (pricing, ordering, tracking, invoicing). Explicitly out of scope for now: Microsoft CSP/ESD subscription management, Autodesk subscriptions, and annuity-order endpoints - these are much larger, vendor-specific surfaces distinct from core distribution. They can be added as a follow-up if there's demand.

## Development

```bash
npm install
npm run build
npm test
npm run lint   # tsc --noEmit
```

## Docker

The image listens on `0.0.0.0` inside the container (`MCP_HTTP_HOST`) and defaults to `AUTH_MODE=gateway`. Publish the port on loopback and pass the S2S secret. In gateway mode the account code and access token arrive on each request as `X-DickerData-Account-Code` and `X-DickerData-Access-Token`; they are not read from the environment.

```bash
docker build -t dicker-data-mcp .
docker run \
  -e CONDUIT_S2S_SECRET="$(openssl rand -hex 32)" \
  -p 127.0.0.1:8080:8080 \
  dicker-data-mcp
```

Do not pass a known placeholder such as `your-s2s-secret` or `changeme`. Startup treats those as unset and exits. Compose refuses to start when `CONDUIT_S2S_SECRET` is unset, sets `AUTH_MODE=gateway`, does not pass `DICKERDATA_ACCOUNT_CODE` or `DICKERDATA_ACCESS_TOKEN`, and publishes `127.0.0.1:8080:8080`. A project `.env` is interpolation only — do not add `env_file` to the gateway service.

```bash
CONDUIT_S2S_SECRET="$(openssl rand -hex 32)" docker compose up
```

Single-tenant HTTP (`AUTH_MODE=env`) still requires the S2S secret, then uses `DICKERDATA_ACCOUNT_CODE` and `DICKERDATA_ACCESS_TOKEN`:

```bash
docker run \
  -e CONDUIT_S2S_SECRET="$(openssl rand -hex 32)" \
  -e AUTH_MODE=env \
  -e DICKERDATA_ACCOUNT_CODE=your-account-code \
  -e DICKERDATA_ACCESS_TOKEN=your-access-token \
  -e MCP_HTTP_HOST=0.0.0.0 \
  -p 127.0.0.1:8080:8080 \
  dicker-data-mcp
```

Local HTTP without a secret is development-only. It binds `127.0.0.1` and logs a warning. A non-loopback `MCP_HTTP_HOST` (including `0.0.0.0`) is overridden and that override is logged:

```bash
MCP_ALLOW_INSECURE_DEV=1 npm run start:http
```

A signed gateway request:

```bash
curl -sS http://127.0.0.1:8080/mcp \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -H "x-gateway-s2s: $X_GATEWAY_S2S" \
  -H "x-dickerdata-account-code: $DICKERDATA_ACCOUNT_CODE" \
  -H "x-dickerdata-access-token: $DICKERDATA_ACCESS_TOKEN" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```
