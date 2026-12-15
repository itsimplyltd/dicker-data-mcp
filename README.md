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
| `AUTH_MODE` | No | HTTP only. `gateway` (default; also the Docker image and Compose setting) or `env`. Gateway mode requires `X-DickerData-Account-Code` and `X-DickerData-Access-Token` on each `/mcp` request and never falls back to `DICKERDATA_*`. `env` uses those variables after S2S auth succeeds. |
| `DICKER_ENABLE_ORDERS` | No | Set to `true` to register `dickerdata_create_order`, which places REAL orders charged to the account. Off by default: the tool is not listed and cannot be called. In gateway mode the request must also be S2S v3 with write tier (see below). |
| `DICKER_MAX_ORDER_VALUE` | When orders are enabled | Per-order value ceiling, a positive decimal in the order currency. There is no default: with `DICKER_ENABLE_ORDERS=true` and this unset (or invalid), `dickerdata_create_order` is not registered. Order value is computed from the per-line `unitPrice` x quantity; an order with any line missing a price is refused. |
| `DICKER_MAX_ORDER_LINES` | No | Maximum lines per order. Default `20`. |
| `DICKER_MAX_LINE_QUANTITY` | No | Maximum quantity on one line. Default `50`. |
| `ITSL_S2S_MIN_VERSION` | No | Raises the minimum S2S version. The floor is 3 and is fixed in code, so this can only tighten; an invalid value counts as 3. The effective minimum is logged at boot. |
| `CONDUIT_S2S_SECRET` | Yes for HTTP | Service-to-service secret. The HTTP server logs an error and exits non-zero when this is empty or a known placeholder. Compose will not start without it. Never commit a real value. |
| `MCP_ALLOW_INSECURE_DEV` | No | Set to exactly `1` only for local development to start HTTP without `CONDUIT_S2S_SECRET`. The server refuses to start if it is set while `AUTH_MODE` is `gateway` (the HTTP default), `NODE_ENV=production`, or `DICKER_ENABLE_ORDERS=true`, whether or not a secret is set. The process logs a warning, does not enforce `X-Gateway-S2S`, and binds `127.0.0.1` only. A non-loopback `MCP_HTTP_HOST` is overridden and logged. A placeholder secret still refuses to start. |
| `MCP_HTTP_HOST` | No | Bind address when a secret is configured. Unset means `0.0.0.0`. The container image sets `0.0.0.0`. Ignored in favor of `127.0.0.1` when the insecure-dev bypass is on. |
| `MCP_HTTP_PORT` | No | HTTP port. Defaults to `8080`. |
| `LOG_LEVEL` | No | `debug`, `info` (default), `warn`, or `error`. |

`/health` stays unauthenticated, does not require `X-Gateway-S2S`, and does not read vendor credentials. The stdio transport does not use `CONDUIT_S2S_SECRET`.

### HTTP authentication

With `MCP_TRANSPORT=http` and `CONDUIT_S2S_SECRET` set, every `/mcp` request must include `X-Gateway-S2S`. Only S2S **version 3** is accepted (this server has never shipped a legacy header, so there is no v1/v2 fallback). The value is `t=<unix seconds>,n=<32 hex nonce>,sh=<signed header names>,v3=<64 hex>`, an HMAC-SHA256 keyed with `CONDUIT_S2S_SECRET` (at least 32 characters) over a canonical string that binds the audience (`dickerdata`), method, the raw path `/mcp`, the SHA-256 of the body, and the SHA-256 of every signed header. The timestamp must be within 30 seconds, and a nonce cannot be replayed. A missing, invalid, replayed or legacy header returns 401. The secret is never written to logs or the response. The verifier is `src/itsl/s2s-v3.ts`, vendored unchanged from the gateway and pinned by a test.

```
X-Gateway-S2S: t=1710000000,n=<32 hex>,sh=x-dickerdata-access-token;...,v3=<64 hex>
```

Headers the gateway sends on every request, all covered by the signature (an unsigned copy is refused):

| Header | Meaning |
|---|---|
| `X-DickerData-Account-Code` | Dicker account code for this request. |
| `X-DickerData-Access-Token` | Dicker long-lived access token for this request. |
| `X-Mcp-Tier` | Caller tier. Only the exact value `write` is write; anything else is read. Honoured only on S2S v3 requests. |
| `X-Mcp-User` | Caller UPN, percent-encoded. Used for the audit log of write-tool calls only. |

Known placeholders are rejected at startup and do not count as a configured secret: `changeme`, `change-me`, `secret`, `example`, `placeholder`, `replace-me`, `your-secret`, `your-s2s-secret`, `s2s-secret`, `replace-with-a-real-secret`. Generate a value with `openssl rand -hex 32`.

In `AUTH_MODE=gateway`, `/mcp` also requires `X-DickerData-Account-Code` and `X-DickerData-Access-Token`. Those headers are the only Dicker Data credentials for that request. A request missing either returns 401 and does not fall back to `DICKERDATA_ACCOUNT_CODE` / `DICKERDATA_ACCESS_TOKEN`.

### Request limits

- HTTP request bodies are capped at 256 KiB (262144 bytes). The body is read once, up to the cap, so the signature can cover its exact bytes: a `Content-Length` above the cap, or a body that grows past it, returns 413 and closes the connection. A request with no `X-Gateway-S2S` header gets 401 before any body is read.
- `tools/call` arguments are capped at 10,000 elements (every array item and object key at any depth). Larger inputs return an `isError` tool result and are never dispatched.

These limits address CVE-2026-111768 / GHSA-46jr-4wx8-v453 (memory exhaustion during validation) and GHSA-f897-62hf-6gxq (no request body / batch cap).

## Tools

### Pricing
- `dickerdata_get_pricing` - PricingRequest price-list (datafeed) pricing + stock-on-hand for one or more product codes. May lag your live account price and stock; dimensions may be null.
- `dickerdata_get_price` - live account price and stock via `POST /api/Dickerdata/GetPrice`, for up to 500 part numbers per call (`productCodes`, or a single `productCode`). More than 500 is rejected with a tool error rather than split into several calls, because every call counts against the 1600/day limit.

### Orders
- `dickerdata_create_order` (**write**, off by default) - place a purchase order, charged to the account the token belongs to. Required: `customerPORef` (sent as `Header.OrderNumber`), `deliveryContact` (`phone`, `email`), `partShipped` (`Y`/`N`), and `deliveryAttention` plus `deliveryAddress` unless `shippingMethod` is `Collect`. Optional: `currencyCode`, `branchAccountCode`, `quoteNumber`, and per item `serialNumbers` and `enduserFields` (vendor-specific; get the required set from Dicker's GetOrderTemplate).
- `dickerdata_get_order_details` - look up a single order.
- `dickerdata_list_orders` - list orders matching account code / order / backorder / PO number.
- `dickerdata_get_order_serials` - shipped serial numbers for an order.
- `dickerdata_get_consignment_status` - shipping/tracking status for a consignment.

### Account
- `dickerdata_list_invoices` - invoices within a date range.
- `dickerdata_get_invoice_details` - line-item detail for a sales order/invoice.

### Microsoft CSP subscriptions (read-only)
- `dickerdata_get_tenant_by_domain` (`domain`) - Microsoft tenant ID for a customer domain.
- `dickerdata_get_subscription_details` (`tenantId`; optional `subscriptionId`, `subscriptionReference`, `stockCode`, `subscriptionType`, `orderId`) - subscriptions for a tenant.
- `dickerdata_get_subscription_renewal` (`tenantId`; optional `subscriptionId`, `orderId`) - renewal detail for a subscription. With only `tenantId` it lists all of that customer's subscriptions.
- `dickerdata_get_customer_entitlements` (`tenantId`) - Microsoft entitlements for a tenant.
- `dickerdata_list_annuity` (`annuityType`, `startBillingDate`, `endBillingDate`) - annuity lines for a billing-date range.
- `dickerdata_csp_invoice_report` (`invoiceStartDate`, `invoiceEndDate`) - CSP invoice report for an invoice-date range.

`tenantId` must be a GUID, `domain` a hostname, and dates `YYYY-MM-DD`; date ranges are capped at 366 days. Dicker does not document response schemas or the allowed `annuityType` values, so responses are passed through untyped.

### Adobe subscriptions (read-only)
- `dickerdata_list_adobe_subscriptions` (`adobeCustomerId`) - the customer's Adobe subscriptions, `GET /api/Adobe/Tenant/{id}/Subscriptions`.
- `dickerdata_preview_adobe_renewal` (`adobeCustomerId`) - Adobe renewal preview, `GET /api/Adobe/PreviewRenewal`. Preview only; it does not create or change a renewal.
- `dickerdata_list_adobe_orders` (`adobeCustomerId`; optional `startDate`, `endDate`, `offerId`, `orderType`, `limit` 1-100, `offset`) - Adobe order history, `GET /api/Adobe/Tenant/{id}/Orders`.

`adobeCustomerId` is Adobe's own customer ID, not a Microsoft tenant ID. It goes into a URL path, so it must be 1 to 64 letters, digits or hyphens and anything else is refused before Dicker is called. Dates are `YYYY-MM-DD` (capped at 366 days when both are given). Every Adobe call is an HTTP GET. The same Adobe paths also accept POST and PATCH (placing orders, changing renewals, creating or updating customers); none of that is implemented. Dicker does not document the response fields, so responses are passed through untyped.

### Read and write tools

Only `dickerdata_create_order` writes (it places a real order). The other seventeen tools are read-only. `dickerdata_create_order` is registered only when `DICKER_ENABLE_ORDERS=true` and `DICKER_MAX_ORDER_VALUE` is set, and:

- over HTTP, in any `AUTH_MODE`, the request is S2S v3 and carries `X-Mcp-Tier: write`. Any other request, including one with no tier header, gets the read tools only; the write tool is neither listed nor callable.
- over stdio (a single-tenant process the operator starts themselves), the flag and ceiling alone decide.

Order input is validated strictly: a non-empty item list of at most `DICKER_MAX_ORDER_LINES` (default 20) lines, every line with a non-empty part number, a whole-number quantity of at least 1 and at most `DICKER_MAX_LINE_QUANTITY` (default 50), and a positive decimal `unitPrice`. The total (price x quantity, summed) must not exceed `DICKER_MAX_ORDER_VALUE`. Anything else is refused before Dicker is called.

Test orders against staging (`DICKERDATA_ENVIRONMENT=staging`) first.

### Untrusted data

Every tool result, including errors, is returned inside `<dicker-data>` ... `</dicker-data>` followed by a short note that the block is data and not instructions. A literal closing tag inside the payload is escaped as `&lt;/dicker-data&gt;`.

## Scope

This is a v1 / MVP surface covering the core distributor workflow (pricing, ordering, tracking, invoicing). Microsoft CSP subscription lookups, tenant/entitlement reads, annuity listing and the CSP invoice report are covered (read-only, see above). The CSP/ESD write endpoints are deliberately excluded and not exposed: creating, cancelling, transitioning or renewing subscriptions, auto-renew changes, tenant creation/edits and association, subscription orders, annuity order confirmation, MCuA signing and opportunity transactions. Still out of scope: Autodesk subscriptions.

## Development

Built on MCP TypeScript SDK v2 (`@modelcontextprotocol/server` and `@modelcontextprotocol/node`, pinned). `/mcp` serves both protocol eras: 2026-07-28 (`server/discover`) natively and 2025-era clients through the stateless legacy fallback. A fresh server is built for every request.

```bash
npm install
npm run build
npm test
npm run lint    # tsc --noEmit
npm run smoke   # signed dual-era smoke test against dist/http.js (run build first)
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
