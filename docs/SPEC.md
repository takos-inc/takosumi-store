# Takosumi Capsule Store (TCS) Open Read API v1.0 (Compatibility)

> TCS 2.0 is the canonical Store contract. See [SPEC-v2.md](./SPEC-v2.md). This document is normative only for the explicit `/tcs/v1` compatibility adapter.

TCS v1 is an unauthenticated HTTP/JSON read API for browsing Capsule listings. Authentication, publishing, and moderation are outside this read contract.

- Content type: `application/json`
- Errors: `{ "error": { "code", "message", "requestId", "details?" } }` (`invalid_argument` 400, `not_found` 404, `not_implemented` 501, `resource_exhausted` 429, `internal_error` 500)
- Pagination: keyset (`{ "items": [...], "nextCursor"? }`, max page size 100)

## Mandatory Endpoints

### `GET /.well-known/tcs` (alias `GET /tcs/v1/server-info`)

Returns `ServerInfo` with `spec.version` (`"1.0"`), `spec.capabilities` (`search`, `filter.*`, `sort.*`, `icons`), `server` (`name`, `software`, `baseUrl`), `listings.count`, facet counts (`categories`, `kinds`, `providers`), optional `contact`, and optional `defaultLocale`.

### `GET /tcs/v1/listings`

Query parameters: `limit?`, `cursor?`, `category?`, `kind?`, `provider?`, `surface?`, `sort?` (`updated` default | `created` | `name`), `locale?` (`ja` | `en`, collation only). Invalid parameters return `400 invalid_argument`.

### `GET /tcs/v1/listings/search?q=<query>`

Same query parameters plus required `q`. Servers without search omit `search` from `capabilities` and return `501 not_implemented`.

### `GET /tcs/v1/listings/{id}`

Returns one `Listing` or `404 not_found`.

## Listing Object

A Listing points to an OpenTofu/Terraform module with presentation metadata. It is not a version lock, install manifest, setup schema, or output projection contract.

```jsonc
{
  "id": "string",
  "source": {
    "git": "https://...",
    "path": "string",
  },
  "kind": "worker | storage | site",
  "surface": "service | building_block | example",
  "provider": "cloudflare",
  "category": "social",
  "suggestedName": "my-app",
  "name": { "ja": "...", "en": "..." },
  "description": { "ja": "...", "en": "..." },
  "badge": { "ja": "...", "en": "..." },
  "iconUrl?": "https://...",
  "publisher?": { "handle": "...", "displayName?": "..." },
  "badges?": ["official"],
  "createdAt": "ISO8601",
  "updatedAt": "ISO8601",
}
```

When present, `iconUrl` is an absolute, credential-free HTTPS URL. If `.well-known/tcs.json` declares a repository-relative icon path, the Store resolves it at one exact source commit, validates and bounds the image bytes, and rehosts digest-addressed bytes before publishing. Any failure omits `iconUrl` without blocking discovery or installation.

## Trust Model

Store trust is server-selection trust. A Listing does not pin a commit or approve an install; no publisher signatures exist in v1. `publisher` and `badges` are local presentation only: clients must not treat a third-party server's `official` badge as a cross-server trust assertion. Trust comes from the servers you choose to query and from the installer reviewing the Git source, ref/commit, OpenTofu plan, and policy checks.

## Install Handoff

The official staging Store at `https://store-staging.takosumi.com` defaults to
`https://app-staging.takosumi.com`. The regular default is
`https://app.takosumi.com`. Visitors can keep a self-hosted destination and
open the matching official dashboard once without changing that preference.
When a custom dashboard is saved, the primary link names its host, the
official dashboard is a separate one-time option, and the copy action uses
the saved destination. A listing cannot set the dashboard origin.

A Listing provides the coordinates for an install link: `<origin>/install?git=<git>&path=<path>&name=<suggestedName>`. The link only pre-fills the install flow; nothing installs automatically, and the target ref/commit is chosen in Takosumi.

`.well-known/tcs.json` is optional Store indexing input for browse presentation. A Store must not treat it as setup, install, execution, output, version, or trust authority.

An app repository may separately provide an optional `.well-known/takosumi.json` document for a Takosumi installer. That file is not
part of TCS. A Store MUST NOT read, validate, proxy, persist, return, merge, or
override it. The installer may observe it from the same selected immutable source snapshot as the module and evaluate it under its own compatibility, policy, Plan, and Run rules. Switching Store
nodes therefore cannot change effective install configuration.

Store servers should reject top-level fields such as `inputs`, `installExperience`, `outputAllowlist`, `variables`, `installConfigId`, `commit`, `source.ref`, and `source.resolvedCommit`.
