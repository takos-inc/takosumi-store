# Takosumi Store

A self-hostable catalog for Takosumi apps (OpenTofu modules). It exposes an open HTTP/JSON read API (`spec/`, "TCS") consumed by Takosumi and Takos clients, plus a web UI for browsing listings and publishing new ones.

## Architecture

- **Stack:** Cloudflare Worker, Hono backend, Solid/Vite SPA, Drizzle/D1, Bun tooling. The Worker serves both the SPA and API on one origin.
- **Read API (TCS 2.0):** `GET /tcs/v2/listings`, `GET /tcs/v2/listings/{scope}/{slug}`, `GET /tcs/v2/listings/{scope}/{slug}/readme`, and `GET /tcs/v2/server-info` (keyset pagination, open CORS, TCS error envelope). Legacy `/tcs/v1` and `/.well-known/tcs` routes remain explicit read-only compatibility adapters. See [docs/SPEC-v2.md](docs/SPEC-v2.md).
- **Publishing:** Account-based registration via Takosumi Accounts OIDC, moderation controls, and install handoff links into a Takosumi `/new` or `/install` flow.
- **Trust model:** server-selection trust. A listing advertises a repository; it does not pin or approve a release. The installer selects a ref or commit, reviews the OpenTofu plan, and enforces its own policy checks.

## Boundaries

The canonical v2 listing is a repository URL `{ source: { git } }` (plus an optional reviewed module `path`) with presentation metadata and browse facets. It is not an install manifest, input schema, output projection, or version lock. The legacy v1 wire schema retains `{ git, path }` only for compatibility. The Store owns its wire schema and does not import `takosumi-contract`.

Repository metadata follows two separate boundaries:

- `.well-known/tcs.json` is optional Store indexing input for browse presentation (such as a repository-relative icon). It cannot declare setup or execution behavior.
- `.well-known/takosumi.json` is an optional, installer-owned Takosumi manifest. The Store does not read, validate, persist, return, merge, or override it. Takosumi reads it from the selected immutable source snapshot.

## Local Development

```bash
bun install
bun run check     # format, typecheck, tests, web build
bun run dev       # wrangler dev (local D1)
```

## Deployment

This repository deploys as a guarded Cloudflare Worker, not an OpenTofu Capsule (there is no `outputs.tf`). Official deployments use:

```bash
bun run deploy -- takosumi-store-worker apply
bun run deploy -- takosumi-store-worker open --version <version>
bun run deploy -- takosumi-store-worker close
```

Each command is a read-only plan until you repeat it with the printed `--confirm` value.

The official read deployment is served at `https://store.takosumi.com` (read-only unless Takosumi Accounts OIDC settings and `SESSION_HASH_SALT` are configured). Production resource IDs, hostnames, and OIDC secrets are operator-owned and stay outside this repository.

## Documentation

- [TCS 2.0 Specification](docs/SPEC-v2.md): canonical open read API
- [TCS 1.0 Compatibility](docs/SPEC.md): legacy `/tcs/v1` adapter contract
- [Deployment Guide](docs/deploy.md): self-hosting, operator releases, and D1 migrations
- [Release Safety](docs/release-safety.md): release gates and schema transition rules
- [Security Policy](SECURITY.md): private vulnerability disclosure

## License

The Store implementation is licensed under [AGPL-3.0-only](LICENSE). The portable TCS contract in [`spec/`](spec/) is MIT licensed. Bundled font notices are shipped in [`web/public/THIRD_PARTY_NOTICES.txt`](web/public/THIRD_PARTY_NOTICES.txt).
