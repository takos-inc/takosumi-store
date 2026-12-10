# Edge Counter - Minimal `takos-inc/edge` `1.0.1` Starter App

A zero-config starter application demonstrating portable Edge deployment on Takoserver (`https://api.takoserver.com`) using `takos-inc/edge` `1.0.1` (`~> 1.0`).

## What it deploys

- `edge_module_worker`: portable Worker identity
- `edge_kv_namespace` (`COUNTER`): persistent visit counter using the portable `edge.kv` facade
- `edge_worker_bundle`, `edge_worker_version`, and `edge_worker_deployment`: immutable Worker bundle and live traffic route
- `edge_worker_endpoint` (`depends_on = [edge_worker_deployment.app]`): canonical HTTPS URL (`launch_url`); `index.mjs` reads `request.url` origin directly

## Endpoints

- `GET /`: interactive HTML landing page with a persistent `+1 Count` button
- `GET /api/visits`: returns `{ visits, greeting, appUrl }`
- `POST /api/visits`: increments the counter in `COUNTER` KV and returns `{ visits, greeting, appUrl }`
- `GET /healthz`: returns `{ status: "ok", app: "edge-starter", appUrl }`

## CLI quickstart

`ModuleWorker` and `EdgeKVNamespace` are metered resources on Takoserver, so `takos-inc/edge` `1.0.1` requires an active Allowance ID (`TAKOFORM_ALLOWANCE_ID`) alongside your Host endpoint and token, even when running strictly within Takoserver's `$1.50/month` free credit.

1. Sign in to Takoserver (`https://takoserver.com/account`) to copy your Host token (`TAKOFORM_TOKEN`) and either copy an existing Allowance ID or create one via the Allowances API:

```bash
export TAKOFORM_ENDPOINT="https://api.takoserver.com"
export TAKOFORM_TOKEN="<your-host-token>"

curl -fsS -X POST "${TAKOFORM_ENDPOINT}/takoform/v1/allowances" \
  -H "Authorization: Bearer ${TAKOFORM_TOKEN}" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: edge-starter-allowance-$(date +%s)" \
  -d '{
    "method": "https://takoserver.com/payment-methods/org-wallet/1.0.0",
    "asset": "USD",
    "maxAmount": "1.50",
    "clientReference": "edge-starter"
  }'
```

2. Export the returned Allowance `id` and apply the module:

```bash
export TAKOFORM_ALLOWANCE_ID="<your-allowance-id>"

tofu -chdir=examples/edge-starter init
tofu -chdir=examples/edge-starter apply
```

## Artifact regeneration

```bash
bun scripts/prepare-edge-starter-artifacts.ts
```
