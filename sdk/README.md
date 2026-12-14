# JavaScript SDK

`client.mjs` is **generated** from [`docs/openapi.yaml`](../docs/openapi.yaml)
by [`scripts/generate-sdk.mjs`](../scripts/generate-sdk.mjs) — do not edit
it by hand.

```bash
npm run sdk:generate   # regenerate sdk/client.mjs after OpenAPI changes
npm run sdk:check      # fail if the committed client is stale
```

The generator is dependency-free (it parses the subset of YAML our
OpenAPI document uses) and the client is dependency-free too: it needs
only `fetch` (Node ≥ 18, browsers). Types are JSDoc, so editors pick
them up without a TypeScript build step.

## Usage

Merchant API key (store integration; limited scopes — see
[`docs/API.md`](../docs/API.md)):

```js
import { LogisticsClient, WEBHOOK_EVENTS } from "./sdk/client.mjs";

const client = new LogisticsClient({
  baseUrl: "https://YOUR-DOMAIN",
  apiKey: "lk_...", // or token: "<session token from POST /login>"
});

const { order } = await client.postMerchantsByMerchantIdOrders({
  merchantId,
  body: {
    externalRef: "STORE-1001",
    customerName: "سارة العتيبي",
    customerPhone: "0500000000",
    pickupAddress: "مستودع المتجر",
    dropoffAddress: "حي النرجس",
    items: [{ description: "صندوق هدايا", quantity: 1 }],
    codAmountMinor: 15000,
  },
  headers: { "Idempotency-Key": "store-1001-create" },
});

const report = await client.getMerchantsByMerchantIdReportsDaily({
  merchantId,
  query: { date: "2026-12-14" },
});
```

- One method per OpenAPI operation, named
  `<method><PathSegments>` with `By<Param>` for path parameters
  (e.g. `getMerchantsByMerchantIdOrdersByOrderId`). Each method's
  JSDoc shows the exact `METHOD /path` it calls.
- Arguments are a single object: path parameters by name, plus
  optional `query` (object; arrays repeat the key), `body` (object →
  JSON, string → raw body for CSV import), and `headers`.
- `apiKey` and `token` are mutually exclusive; both are sent as
  `Authorization: Bearer …`. `setApiKey()` / `setToken()` swap the
  credential (e.g. after `POST /login`).
- Non-2xx responses throw `LogisticsApiError` with `status`, `code`
  and `data` from the API error envelope.
- `WEBHOOK_EVENTS` lists every subscribable webhook event name.
- `client.request(method, path, { query, body, headers })` is the
  low-level escape hatch every generated method uses.
