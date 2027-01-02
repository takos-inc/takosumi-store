# Deploying Takosumi Store

Takosumi Store ships as a guarded Cloudflare Worker deployment, not an OpenTofu Capsule (there is no `outputs.tf`). Use the self-host wrapper for independent deployments or `bun run deploy` for official operator releases.

## Self-Host with Wrangler

Provision uniquely named self-host resources and keep your realized Wrangler config outside this repository:

```bash
bun install
export STORE_WRANGLER_CONFIG=/path/to/takosumi-store.production.toml

bunx wrangler d1 create my-store-db
bunx wrangler kv namespace create my-store-kv
bunx wrangler r2 bucket create my-store-icons

bun run deploy:self-host -- \
  --i-understand-this-is-self-host \
  --config "$STORE_WRANGLER_CONFIG"

# Optional: enable account-based publishing
bunx wrangler secret put SESSION_HASH_SALT --config "$STORE_WRANGLER_CONFIG"
# Also set TAKOSUMI_ACCOUNTS_ISSUER_URL and TAKOSUMI_ACCOUNTS_CLIENT_ID
# and register redirect_uri <origin>/account/callback with the issuer.
```

- Set `[vars].APP_URL` to your non-official HTTPS origin.
- Self-host deployments must never reuse `store.takosumi.com` (including subdomains, URL paths, case variants, trailing dots, and the standard HTTPS port), the Worker name `takosumi-store`, or official backing resource names. The self-host wrapper fails closed if any official identity is configured.
- A rejected target or build failure happens before Wrangler deployment starts. If Wrangler cannot be started, nothing was sent to Wrangler. If a started Wrangler deployment exits nonzero or is interrupted, its result is indeterminate because an upload may already have succeeded. Check the configured target and the deployed Worker Version before retrying. The wrapper does not retry or automatically roll back.
- Publishing stays disabled unless `SESSION_HASH_SALT`, `TAKOSUMI_ACCOUNTS_ISSUER_URL`, and `TAKOSUMI_ACCOUNTS_CLIENT_ID` are set.

### Publisher sessions

The issuer can sign a browser out without telling the Store, so the Store asks it again:

- The publish and manage pages go through the issuer when it last confirmed the session more than 5 minutes ago. The publisher sees no prompt while the issuer still knows the browser. Public pages never do this, and keep working while the issuer is down.
- After 30 minutes without a confirmation, every publishing, account and moderation request answers `401` until the publisher goes through the issuer again. What they typed into the publish form is kept in the tab for the same publisher.
- A session ends 7 days after its last confirmation and at most 30 days after it began. One confirmation writes one D1 row, plus one KV write and one KV delete for the sign-in state.
- "Sign out" ends the session here, then opens `<issuer>/sign-out?return=<store origin>`, which ends the sign-in itself. Deploy an issuer with that page first. If the issuer does not answer `200` there, the publisher stays in the Store, which says that they may still be signed in to the issuer.

## Consuming the Store

Takosumi and Takos clients read the CORS-open [TCS 2.0 read API](./SPEC-v2.md) directly. The [TCS 1.0 contract](./SPEC.md) remains only for the `/tcs/v1` compatibility adapter.

## Shared staging code and web assets

For a routine staging update, set `TAKOSUMI_STORE_WRANGLER_CONFIG` and
`TAKOSUMI_STORE_PUBLIC_ORIGIN` to the realized staging config and its origin.
Run `bun run deploy -- takosumi-store-staging-code`. This checks the live
tables and indexes, runs the Store checks, publishes the bundle and assets,
and verifies health, discovery and recommended listings. It refuses production.
It does not migrate D1 or certify the migration history. Reconcile any ledger
differences separately before a schema release.

For a reviewed staging-only upgrade of the 44 legacy official listing module
paths, use [`takosumi-store-staging-paths`](./release-safety.md#staging-listing-path-upgrade).

## Official Operator Release

Run official releases only from this owning repository:

```bash
export TAKOSUMI_STORE_WRANGLER_CONFIG=/path/to/operator-realized-wrangler.toml
export TAKOSUMI_STORE_PUBLIC_ORIGIN=https://store-staging.example.net
export TAKOSUMI_STORE_WORKER_CONFIG_SHA256=<sha256-of-realized-wrangler-config>
export TAKOSUMI_STORE_EXPECTED_WORKER=<exact-realized-worker-name>
export TAKOSUMI_STORE_EXPECTED_DATABASE_ID=<exact-realized-database-id>
export TAKOSUMI_STORE_MAINTENANCE_WORKER=<worker-that-answers-while-closed>
export CLOUDFLARE_ACCOUNT_ID=<account-id>
export CLOUDFLARE_API_TOKEN=<token>

bun run deploy -- takosumi-store-worker apply
bun run deploy -- takosumi-store-worker apply --confirm <printed-value>
bun run deploy -- takosumi-store-worker open --version <printed-version>
bun run deploy -- takosumi-store-worker open --version <printed-version> --confirm <printed-value>
```

Without `--confirm`, every step only reads and prints its plan.

| Step | Changes | Leaves alone |
| --- | --- | --- |
| `apply` | The Worker code and assets | Hostnames and cron |
| `open` | The configured cron, then the configured hostnames | Code |
| `close` | The same hostnames, back to the maintenance Worker, then removes the cron | Code |

`close` works from any checkout and needs only the config, the maintenance Worker name and the Cloudflare credentials:

```bash
bun run deploy -- takosumi-store-worker close
bun run deploy -- takosumi-store-worker close --confirm <printed-value>
```

Every route in the config must be a custom domain that already points at the Store or the maintenance Worker. The command does not create hostnames.

The entrypoint derives the Worker target solely from the realized config, verifies the config digest, Worker name, and D1 database ID fences, requires `TAKOSUMI_STORE_PUBLIC_ORIGIN` to match `[vars].APP_URL`, replays the dry-run `index.js` bundle with `--no-bundle`, and probes `/healthz`, `/tcs/v2/server-info` and `/tcs/v2/listings?limit=1` for up to two minutes once the Store is open. A failed readback is indeterminate: read the target, and close the Store if customers could see the problem. See [release-safety.md](./release-safety.md).

### D1 Schema Migration (`takosumi-store-schema-current`)

Forward D1 schema migrations (including `0009_v2_git_identity.sql`) are irreversible and run through a dedicated surface before `takosumi-store-worker`:

```bash
export TAKOSUMI_STORE_SCHEMA_DATABASE_ID=<exact-realized-database-id>
export TAKOSUMI_STORE_SCHEMA_DATABASE_NAME=<exact-realized-database-name>
export TAKOSUMI_STORE_SCHEMA_REVIEW_COMMIT=<reviewed-git-commit>
export TAKOSUMI_STORE_SCHEMA_REVIEWER=<independent-reviewer-identity>
export TAKOSUMI_STORE_SCHEMA_REVIEW_SHA256=<sha256-of-canonical-pending-manifest>
export TAKOSUMI_STORE_SCHEMA_CONFIG_SHA256=<sha256-of-realized-wrangler-config>
export TAKOSUMI_STORE_RELEASE_STATE_DIR=/private/path/outside/all-repositories

bun run deploy -- takosumi-store-schema-current
```

Before mutating D1, this command runs `bun run check`, verifies commit/config/database fences, audits canonical Git URL collisions read-only, writes a mode-0600 snapshot outside every repository, applies only the reviewed pending migration suffix, and verifies ledger, index, and row readback. `takosumi-store-worker` refuses to publish until the remote `d1_migrations` ledger contains every checked-in migration.

## Official Listing Icon Indexing

Repository `.well-known/tcs.json` documents may declare an HTTPS icon URL or a repository-relative icon path. The official content adapter resolves the exact source commit, validates bounded image bytes, uploads a digest-addressed object to the Store `ICONS` R2 bucket, and stores only the Store-owned HTTPS URL after readback. Any fetch, validation, or upload error omits `iconUrl` rather than falling back to the remote source URL.
