# Edge Counter — Minimal `takos-inc/edge` `1.0.0` Starter App

A zero-config starter application demonstrating portable Edge deployment on Takoserver (`https://api.takoserver.com`) using `takos-inc/edge` `~> 1.0`.

## What it deploys

- `edge_module_worker` — portable Worker identity
- `edge_kv_namespace` (`COUNTER`) — persistent visit counter using the portable `edge.kv` facade
- `edge_worker_bundle`, `edge_worker_version`, and `edge_worker_deployment` — immutable Worker bundle and live traffic route
- `edge_worker_endpoint` (`depends_on = [edge_worker_deployment.app]`) — canonical HTTPS URL (`launch_url`); `index.mjs` reads `request.url` origin directly

## Endpoints

- `GET /` — interactive HTML landing page with a persistent `+1 Count` button
- `GET /api/visits` — returns `{ visits, greeting, appUrl }`
- `POST /api/visits` — increments the counter in `COUNTER` KV and returns `{ visits, greeting, appUrl }`
- `GET /healthz` — returns `{ status: "ok", app: "edge-starter", appUrl }`

## CLI quickstart

```bash
export TAKOFORM_ENDPOINT="https://api.takoserver.com"
export TAKOFORM_TOKEN="<your-host-token>"

tofu -chdir=examples/edge-starter init
tofu -chdir=examples/edge-starter apply
```

## Artifact regeneration

```bash
bun scripts/prepare-edge-starter-artifacts.ts
```
