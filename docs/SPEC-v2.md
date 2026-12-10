# Takosumi Capsule Store (TCS) 2.0

TCS 2.0 is an open, read-only discovery contract for Store implementations. A Store advertises repositories and presentation metadata; it does not select, install, execute, or configure a module.

Any third-party Store may implement this contract without Takosumi Accounts or the official Store UI. Implementers own their publisher and moderation policy; those policies must not add install authority to the v2 wire response.

- Machine-readable contract: [`spec/v2/index.ts`](../spec/v2/index.ts)
- Source parser fixtures: [`spec/fixtures/listing-v2.ts`](../spec/fixtures/listing-v2.ts)
- Conformance tests: `test/listing-v2-source-contract.test.ts`, `test/read-api-v2.test.ts`

## Listing Shape

The canonical source is the repository URL, plus an optional reviewed module path:

```json
{
  "source": {
    "git": "https://github.com/example/app",
    "path": "deploy/opentofu"
  }
}
```

- `git`: credential-free HTTPS URL. Query strings, fragments, embedded credentials, percent-encoding, Unicode hosts/paths, IPv6 authorities, and empty / `.` / `..` segments are rejected. Trailing slashes and `.git` suffixes are normalized away. The canonical URL is the v2 deduplication key.
- `path`: optional canonical repository-relative directory (`.` or omitted for the repository root). It is discovery context only, never install authority: the installer still resolves it against the scanned immutable source snapshot and confirms with the user before running anything.

A v2 `Listing` may also include:

- `id`, `scope`, `slug`, and `suggestedName` for presentation and stable links
- Localized `name`, `description`, and `badge` text
- Optional HTTPS `iconUrl`
- Optional `category` and `tags` display facets (tag predicates are not part of v2 reads)
- Optional publisher attribution and server-local curation badges
- `createdAt` and `updatedAt` timestamps

Provider, kind, surface, ref, resolved commit, inputs, `InstallConfig`, output policy, and credentials are not TCS 2.0 fields. A Store may retain legacy fields internally for v1 compatibility, but must not return them from v2 or treat them as install authority.

The Store never fetches, validates, proxies, persists, or returns `.well-known/takosumi.json`.

## Read Endpoints

All endpoints are unauthenticated JSON `GET`s with open CORS (`Access-Control-Allow-Origin: *`). Errors use the TCS error envelope, and malformed cursors or queries return `400 invalid_argument`.

- `GET /tcs/v2/server-info`: v2 server info (`spec.version: "2.0"`)
- `GET /tcs/v2/listings`: keyset-paginated listings (`{ items, nextCursor? }`, sorted by `updated` or `created`)
- `GET /tcs/v2/listings/search?q=...`: reserved; the official server returns `501 not_implemented`
- `GET /tcs/v2/listings/{scope}/{slug}`: listing detail
- `GET /tcs/v2/listings/{scope}/{slug}/readme`: optional repository-root README presentation

`GET /.well-known/tcs` remains the explicit v1 compatibility document and advertises `spec.versions: ["1.0", "2.0"]`.

Bounded list filters are `category` and `scope`; combining them returns `400 invalid_argument`.

## Legacy Migration Integrity

Migration `0009_v2_git_identity.sql` materializes `listings.git_identity` with the same URL normalization rules as the v2 parser. A unique constraint causes SQLite to refuse the migration if legacy rows contain duplicate canonical Git URLs or invalid sources.

## Publisher Handoff

The v2 publisher API accepts `{ source: { git } }` without emitting executable paths. Repository-only listings hand off `git` and `suggestedName`; listings with a reviewed module path also pass `path`. The link fragment may carry `tcsBase` (Store origin) and `tcsListing` (listing ID) for display context while the installer selects and reviews the source snapshot. Legacy `/publish/listings` and `/tcs/v1` routes remain explicit compatibility adapters.
