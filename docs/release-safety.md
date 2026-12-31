# Store Release Safety

This repository is the release authority for its Worker and D1 schema. `takos-control` holds cross-repository policy and contract checks only; it owns no Store credentials or production configuration. Self-host deployment is a separate authority.

## Shared staging code and web assets

For a routine staging update, set `TAKOSUMI_STORE_WRANGLER_CONFIG` and
`TAKOSUMI_STORE_PUBLIC_ORIGIN` to the realized staging config and its origin.
Run `bun run deploy -- takosumi-store-staging-code`. This checks the live
tables and indexes, runs the Store checks, publishes the bundle and assets,
and verifies health, discovery and recommended listings. It refuses production.
It does not migrate D1 or certify the migration history. Reconcile any ledger
differences separately before a schema release.

The shared `takosumi-store-staging` Worker must bind the Accounts staging grant
RPC in its operator-owned Wrangler config:

```toml
[[services]]
binding = "FEDERATED_GRANT_STATUS"
service = "takosumi-auth-staging"
entrypoint = "AccountsFederatedGrantStatus"
```

The staging deploy entrypoint refuses this exact shared target if the binding
is absent or points to another service/entrypoint. It is not required for
production, self-hosted Stores, or other isolated staging targets.

## Staging listing path upgrade

The separate `takosumi-store-staging-paths` surface plans a staging-only path
repair. It changes only the 44 visible official rows from
`deploy/takoform-edge-v1` to the exact module paths in `OFFICIAL_SOURCES`.
The Edge Starter row, the in-development row, and every other listing field
remain unchanged.

```bash
export TAKOSUMI_STORE_WRANGLER_CONFIG=/private/operator/store-staging.toml
export TAKOSUMI_STORE_PUBLIC_ORIGIN=https://store-staging.takosumi.com
export TAKOSUMI_STORE_STAGING_PATHS_STATE_DIR=/private/operator/store-staging-paths

bun run deploy -- takosumi-store-staging-paths --plan
# Review the 44-row plan, then pass its exact digest:
bun run deploy -- takosumi-store-staging-paths --apply --plan-sha256 <reviewed-plan-sha256>
# If post-readback needs reversal, use the same plan digest:
bun run deploy -- takosumi-store-staging-paths --rollback --plan-sha256 <reviewed-plan-sha256>
```

Planning reads the staging D1 snapshot and the public v2 listing projection.
Apply requires the same clean source commit, source manifest, realized config,
D1 rows, and public listing tuples. The update and optional rollback each use
one path-only CAS statement. Before/after snapshots and rollback SQL are kept
with mode 0600 in the private state directory outside every repository. A
failed post-readback is indeterminate: inspect those files before any further
action. This staging-only repair does not publish or change production paths,
tags, or source pins.

## Worker Release (`takosumi-store-worker`)

Prepare a local candidate with the explicit dry-run flag before requesting a
release review:

```bash
TMPDIR=/root/dev/tmp bun run deploy -- takosumi-store-worker --dry-run
```

This requires the same realized local config, its SHA-256 fence, exact Worker
and D1 IDs, built assets, a clean source commit before and after the owner
check, and the owner check itself. Cloudflare account and credential-shaped
environment variables are removed from the check and Wrangler subprocesses.
Wrangler's metrics and CF fetch flags are set to false, and its banner is
hidden. It calls only Wrangler `deploy --dry-run` bundling, then reports the
full bundle and asset digests and their local paths. It does not read remote
D1, inspect versions, publish, or certify that the remote migration ledger is
current.
The ordinary release below still performs those checks before publication.
To verify that candidate preparation stays offline, invoke it with an empty
HOME and blocked network access.
Unknown, repeated, or mixed flags are rejected before any release work begins.

```bash
export TAKOSUMI_STORE_WRANGLER_CONFIG=/private/operator/store-staging.toml
export TAKOSUMI_STORE_PUBLIC_ORIGIN=https://store-staging.example.net
export TAKOSUMI_STORE_WORKER_CONFIG_SHA256=<sha256-of-realized-wrangler-config>
export TAKOSUMI_STORE_EXPECTED_WORKER=<exact-realized-worker-name>
export TAKOSUMI_STORE_EXPECTED_DATABASE_ID=<exact-realized-database-id>

bun run deploy -- takosumi-store-worker
```

- All target identity comes from the realized Wrangler config outside the repository; templates and placeholders are rejected, and no second `--name` flag is accepted.
- `TAKOSUMI_STORE_PUBLIC_ORIGIN` must be HTTPS and equal `[vars].APP_URL`.
- Publication is gated on a complete remote `d1_migrations` ledger and replays the exact dry-run `index.js` bundle with `--no-bundle`, checking bundle and `dist` digests before and after publish.
- Release completes only when `GET <origin>/tcs/v2/server-info` returns spec `2.0` with matching `server.baseUrl` and `GET <origin>/tcs/v2/listings?limit=1` returns an `items` array.
- A failed readback is indeterminate. Inspect live versions and use the recorded previous version with the same realized config rather than guessing.

## Schema Transition (`takosumi-store-schema-current`)

```bash
bun run deploy -- takosumi-store-schema-current
```

- Requires reviewed commit, reviewer identity, canonical pending migration-manifest digest, realized-config digest, D1 database ID/name, public origin, and a private state directory.
- Verifies that the remote migration ledger is an exact prefix of checked-in files, audits canonical URL uniqueness read-only, writes a mode-0600 snapshot outside every repository, applies the pending suffix, and reads back ledger, `git_identity`, indexes, `listings`, `reports`, and `report_rate_limits`.
- Run to completion before `takosumi-store-worker`. No down-migration or blind retry exists; reconcile forward from the private snapshot and live D1 readback if interrupted.

## Authority Separation

- `bun run deploy:self-host`: operator-owned, non-official resources only, with external Wrangler config.
- `takosumi-store-official-listings`: separate mutable content synchronization surface with its own reviewed snapshot.
- Secrets, realized Wrangler configs, release journals, and snapshots stay outside public repositories. A task, branch, or green check never grants production authority.
