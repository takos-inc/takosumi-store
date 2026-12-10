import { Hono } from "hono";
import type { Env, Variables } from "../types.ts";
import { createD1Db, type StoreDb } from "../db/client.ts";
import {
  getListingById,
  getListingByScopeSlug,
  getListingByIdV2,
  getListingByScopeSlugV2,
  hasVisibleListingById,
  queryListings,
  queryListingsV2,
} from "../db/listings-store.ts";
import {
  MAX_SIGNAL_EVENTS_PER_VIEWER_HOUR,
  recordListingSignalEvent,
  reserveSignalRateLimit,
  SIGNAL_EVENT_TYPES,
  utcDayString,
  type SignalEventType,
} from "../db/signals-store.ts";
import { buildServerInfo, buildServerInfoV2 } from "../lib/server-info.ts";
import { fetchListingReadme, fetchListingReadmeV2 } from "../lib/readme.ts";
import { jsonError, tcsError, type TcsContext } from "../lib/http.ts";
import {
  LIST_SORTS,
  LISTING_KINDS,
  LISTING_SURFACES,
  type ListListingsQuery,
  type Locale,
} from "../../../spec/api.ts";
import type {
  ListListingsV2Query,
  ListListingsV2Sort,
} from "../../../spec/v2/api.ts";
import type { ListingSourceV2 } from "../../../spec/v2/listing-source.ts";

const MAX_SIGNAL_EVENT_BODY_BYTES = 1024;

type BoundedReadResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: "too_large" | "invalid_utf8" };

async function readBoundedText(
  request: Request,
  maxBytes: number,
): Promise<BoundedReadResult> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    return { ok: false, reason: "too_large" };
  }
  if (!request.body) return { ok: true, text: "" };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) {
        await reader.cancel();
        return { ok: false, reason: "too_large" };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return {
      ok: true,
      text: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    };
  } catch {
    return { ok: false, reason: "invalid_utf8" };
  }
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function signalHashingSalt(c: TcsContext): string | null {
  const salt =
    c.env.REPORT_HASH_SALT?.trim() || c.env.SESSION_HASH_SALT?.trim();
  return salt || null;
}

/**
 * Normalize a listing's module path for README cache keys identically to
 * `fetchListingReadme` (`src/backend/lib/readme.ts`), so equivalent spellings
 * (`undefined`, `""`, `"."`, `"./dir/"`, `"/dir/"`) share one canonical key.
 */
function normalizeReadmeCachePath(path?: string): string {
  const trimmed = (path ?? "")
    .trim()
    .replace(/^(?:\.\/|\/)+/u, "")
    .replace(/\/+$/u, "");
  return trimmed === "" || trimmed === "." ? "." : trimmed;
}

/**
 * KV cache key for a v2 listing README. Includes normalized `source.path`
 * alongside the Git repository URL so moving a listing to a new module
 * directory within the same repository never serves a stale README from the
 * previous directory.
 */
export function readmeV2CacheKey(source: ListingSourceV2): string {
  return `readme:v2:${source.git}#${normalizeReadmeCachePath(source.path)}`;
}

type ParseResult =
  | { ok: true; query: ListListingsQuery & { q?: string } }
  | { ok: false; response: Response };

type ParseV2Result =
  { ok: true; query: ListListingsV2Query } | { ok: false; response: Response };

/** Canonical public base url for ServerInfo / self de-dup. */
function baseUrlOf(c: TcsContext): string {
  const fromEnv = c.env.APP_URL?.trim();
  if (fromEnv) return fromEnv.replace(/\/+$/, "");
  return new URL(c.req.url).origin;
}

function parseCommonQuery(c: TcsContext): ParseResult {
  const q = c.req.query();
  const query: ListListingsQuery & { q?: string } = {};

  if (q.limit !== undefined) {
    const n = Number(q.limit);
    if (!Number.isInteger(n) || n < 1) {
      return {
        ok: false,
        response: tcsError(
          c,
          "invalid_argument",
          "`limit` must be a positive integer",
        ),
      };
    }
    (query as { limit?: number }).limit = n;
  }
  if (q.cursor !== undefined) (query as { cursor?: string }).cursor = q.cursor;
  if (q.category !== undefined) {
    (query as { category?: string }).category = q.category;
  }
  if (q.tag !== undefined) {
    (query as { tag?: string }).tag = q.tag;
  }
  if (q.provider !== undefined) {
    (query as { provider?: string }).provider = q.provider;
  }
  if (q.scope !== undefined) {
    (query as { scope?: string }).scope = q.scope;
  }
  if (q.kind !== undefined) {
    if (!LISTING_KINDS.includes(q.kind as (typeof LISTING_KINDS)[number])) {
      return {
        ok: false,
        response: tcsError(
          c,
          "invalid_argument",
          `unknown \`kind\`: ${q.kind}`,
        ),
      };
    }
    (query as { kind?: (typeof LISTING_KINDS)[number] }).kind =
      q.kind as (typeof LISTING_KINDS)[number];
  }
  if (q.surface !== undefined) {
    if (
      !LISTING_SURFACES.includes(q.surface as (typeof LISTING_SURFACES)[number])
    ) {
      return {
        ok: false,
        response: tcsError(
          c,
          "invalid_argument",
          `unknown \`surface\`: ${q.surface}`,
        ),
      };
    }
    (query as { surface?: (typeof LISTING_SURFACES)[number] }).surface =
      q.surface as (typeof LISTING_SURFACES)[number];
  }
  if (q.sort !== undefined) {
    if (!LIST_SORTS.includes(q.sort as (typeof LIST_SORTS)[number])) {
      return {
        ok: false,
        response: tcsError(
          c,
          "invalid_argument",
          `unknown \`sort\`: ${q.sort}`,
        ),
      };
    }
    (query as { sort?: (typeof LIST_SORTS)[number] }).sort =
      q.sort as (typeof LIST_SORTS)[number];
  }
  if (q.locale !== undefined) {
    if (q.locale !== "ja" && q.locale !== "en") {
      return {
        ok: false,
        response: tcsError(c, "invalid_argument", "`locale` must be ja or en"),
      };
    }
    (query as { locale?: Locale }).locale = q.locale;
  }
  return { ok: true, query };
}

function parseV2Include(
  c: TcsContext,
):
  | { readonly ok: true; readonly include?: "in_development" }
  | { readonly ok: false; readonly response: Response } {
  const raw = c.req.query("include");
  if (raw === undefined) return { ok: true };
  if (raw === "in_development") return { ok: true, include: "in_development" };
  return {
    ok: false,
    response: tcsError(
      c,
      "invalid_argument",
      "`include` only supports `in_development`",
    ),
  };
}

/** v2 query parser: only presentation facets are accepted on the wire. */
function parseV2Query(c: TcsContext): ParseV2Result {
  const q = c.req.query();
  const query: ListListingsV2Query = {};
  const parsedInclude = parseV2Include(c);
  if (!parsedInclude.ok) return parsedInclude;
  if (parsedInclude.include) {
    (query as { include?: "in_development" }).include = parsedInclude.include;
  }
  if (q.limit !== undefined) {
    const n = Number(q.limit);
    if (!Number.isInteger(n) || n < 1) {
      return {
        ok: false,
        response: tcsError(
          c,
          "invalid_argument",
          "`limit` must be a positive integer",
        ),
      };
    }
    (query as { limit?: number }).limit = n;
  }
  if (q.cursor !== undefined) (query as { cursor?: string }).cursor = q.cursor;
  if (q.category !== undefined)
    (query as { category?: string }).category = q.category;
  if (q.scope !== undefined) (query as { scope?: string }).scope = q.scope;
  if (q.category !== undefined && q.scope !== undefined) {
    return {
      ok: false,
      response: tcsError(
        c,
        "invalid_argument",
        "v2 does not combine `category` and `scope` filters",
      ),
    };
  }
  if (q.sort !== undefined) {
    if (
      q.sort !== "updated" &&
      q.sort !== "created" &&
      q.sort !== "recommended"
    ) {
      return {
        ok: false,
        response: tcsError(c, "invalid_argument", "unknown `sort`"),
      };
    }
    (query as { sort?: ListListingsV2Sort }).sort = q.sort;
  }
  if (q.locale !== undefined) {
    if (q.locale !== "ja" && q.locale !== "en") {
      return {
        ok: false,
        response: tcsError(c, "invalid_argument", "`locale` must be ja or en"),
      };
    }
    (query as { locale?: "ja" | "en" }).locale = q.locale;
  }
  for (const legacyFacet of ["kind", "surface", "provider"] as const) {
    if (q[legacyFacet] !== undefined) {
      return {
        ok: false,
        response: tcsError(
          c,
          "invalid_argument",
          `v2 does not expose \`${legacyFacet}\` as an install or provider field`,
        ),
      };
    }
  }
  for (const unboundedFacet of ["q", "tag"] as const) {
    if (q[unboundedFacet] !== undefined) {
      return {
        ok: false,
        response: tcsError(
          c,
          "not_implemented",
          `v2 does not implement unbounded \`${unboundedFacet}\` filtering`,
        ),
      };
    }
  }
  return { ok: true, query };
}

/** Resolve the store handle for a request. Overridable in tests. */
export type DbResolver = (c: TcsContext) => StoreDb;

export interface ReadRoutesOptions {
  readonly clock?: () => Date;
  readonly maxSignalEventsPerHour?: number;
}

const defaultResolveDb: DbResolver = (c) => createD1Db(c.env.DB);

export function createReadRoutes(
  resolveDb: DbResolver = defaultResolveDb,
  opts: ReadRoutesOptions = {},
): Hono<{ Bindings: Env; Variables: Variables }> {
  const app = new Hono<{ Bindings: Env; Variables: Variables }>();
  const clock = opts.clock ?? (() => new Date());
  const maxSignalEventsPerHour =
    opts.maxSignalEventsPerHour ?? MAX_SIGNAL_EVENTS_PER_VIEWER_HOUR;

  const serverInfoHandler = async (c: TcsContext) => {
    const info = await buildServerInfo(resolveDb(c), baseUrlOf(c));
    return c.json(info);
  };

  app.get("/.well-known/tcs", serverInfoHandler);
  app.get("/tcs/v1/server-info", serverInfoHandler);

  const serverInfoV2Handler = async (c: TcsContext) => {
    const info = await buildServerInfoV2(resolveDb(c), baseUrlOf(c));
    return c.json(info);
  };

  app.get("/tcs/v2/server-info", serverInfoV2Handler);

  app.get("/tcs/v1/listings", async (c: TcsContext) => {
    const parsed = parseCommonQuery(c);
    if (!parsed.ok) return parsed.response;
    const { page, cursorError } = await queryListings(
      resolveDb(c),
      parsed.query,
    );
    if (cursorError) return tcsError(c, "invalid_argument", "invalid `cursor`");
    return c.json(page);
  });

  app.get("/tcs/v1/listings/search", async (c: TcsContext) => {
    const rawQ = c.req.query("q");
    if (!rawQ || rawQ.trim() === "") {
      return tcsError(c, "invalid_argument", "`q` is required");
    }
    const q: string = rawQ;
    const parsed = parseCommonQuery(c);
    if (!parsed.ok) return parsed.response;
    const { page, cursorError } = await queryListings(resolveDb(c), {
      ...parsed.query,
      q,
    });
    if (cursorError) return tcsError(c, "invalid_argument", "invalid `cursor`");
    return c.json(page);
  });

  // Canonical get by `scope/slug` (two path segments).
  app.get("/tcs/v1/listings/:scope/:slug", async (c: TcsContext) => {
    const scope = c.req.param("scope");
    const slug = c.req.param("slug");
    if (!scope || !slug) return tcsError(c, "not_found", "missing scope/slug");
    const listing = await getListingByScopeSlug(resolveDb(c), scope, slug);
    if (!listing) {
      return tcsError(c, "not_found", `no listing ${scope}/${slug}`);
    }
    return c.json(listing);
  });

  // Registry-grade detail: the source repo's README, fetched (SSRF-guarded)
  // from the listing's own repository pointer and cached in KV. 404 when absent.
  app.get("/tcs/v1/listings/:scope/:slug/readme", async (c: TcsContext) => {
    const scope = c.req.param("scope");
    const slug = c.req.param("slug");
    if (!scope || !slug) return tcsError(c, "not_found", "missing scope/slug");
    const listing = await getListingByScopeSlug(resolveDb(c), scope, slug);
    if (!listing) {
      return tcsError(c, "not_found", `no listing ${scope}/${slug}`);
    }
    const src = listing.source;
    const cacheKey = `readme:${src.git}#${src.path}`;
    if (c.env.KV) {
      const cached = await c.env.KV.get(cacheKey);
      if (cached === "none") return tcsError(c, "not_found", "no README");
      if (cached) {
        return c.json(JSON.parse(cached) as unknown, 200, {
          "cache-control": "public, max-age=600",
        });
      }
    }
    const readme = await fetchListingReadme(src);
    if (c.env.KV) {
      // Cache a hit for an hour, but a miss only briefly: a "no README" result
      // may be a transient fetch failure (rate limit / timeout), so it must
      // self-heal instead of hiding a real README for an hour.
      await c.env.KV.put(cacheKey, readme ? JSON.stringify(readme) : "none", {
        expirationTtl: readme ? 3_600 : 120,
      });
    }
    if (!readme) return tcsError(c, "not_found", "no README");
    return c.json(readme, 200, { "cache-control": "public, max-age=600" });
  });

  app.get("/tcs/v1/listings/:id", async (c: TcsContext) => {
    const id = c.req.param("id");
    if (!id) return tcsError(c, "not_found", "missing listing id");
    const listing = await getListingById(resolveDb(c), id);
    if (!listing) return tcsError(c, "not_found", `no listing with id ${id}`);
    return c.json(listing);
  });

  // TCS 2.0: repository discovery plus the reviewed module. Ambiguous legacy rows are
  // filtered by the DB projection and never selected arbitrarily.
  app.get("/tcs/v2/listings", async (c: TcsContext) => {
    const parsed = parseV2Query(c);
    if (!parsed.ok) return parsed.response;
    const { page, cursorError } = await queryListingsV2(
      resolveDb(c),
      parsed.query,
      clock(),
    );
    if (cursorError) return tcsError(c, "invalid_argument", "invalid `cursor`");
    return c.json(page);
  });

  // Privacy-preserving engagement signal ingestion for `sort=recommended`.
  // Accepts anonymous `view` / `install_start` events, deduplicated to at most
  // 1 per (listing, event, utc_day, salted_ip_hash) and burst rate-limited by IP.
  app.post("/tcs/v2/listings/:scope/:slug/events", async (c: TcsContext) => {
    const scope = c.req.param("scope");
    const slug = c.req.param("slug");
    if (!scope || !slug) return tcsError(c, "not_found", "missing scope/slug");

    // Check hashing salt before touching D1 to avoid unconfigured probing or
    // 404-vs-503 existence oracles.
    const salt = signalHashingSalt(c);
    if (!salt) {
      return jsonError(
        c,
        503,
        "failed_precondition",
        "signal ingestion is not configured",
      );
    }

    const readBody = await readBoundedText(
      c.req.raw,
      MAX_SIGNAL_EVENT_BODY_BYTES,
    );
    if (!readBody.ok) {
      return tcsError(
        c,
        "invalid_argument",
        readBody.reason === "too_large"
          ? "event body too large"
          : "invalid UTF-8 body",
      );
    }
    const body = (() => {
      try {
        return JSON.parse(readBody.text) as unknown;
      } catch {
        return null;
      }
    })();
    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      typeof (body as { event?: unknown }).event !== "string" ||
      !SIGNAL_EVENT_TYPES.includes(
        (body as { event: string }).event as SignalEventType,
      )
    ) {
      return tcsError(
        c,
        "invalid_argument",
        '`event` must be "view" or "install_start"',
      );
    }
    const event = (body as { event: SignalEventType }).event;

    const db = resolveDb(c);
    const now = clock();
    const clientIp = c.req.header("cf-connecting-ip")?.trim() || "unknown";
    const ipHash = await sha256Hex(`${salt}\0signal-ip\0${clientIp}`);

    // Rate-limit before listing lookup so floods cannot probe D1 unthrottled.
    if (
      !(await reserveSignalRateLimit(db, ipHash, now, maxSignalEventsPerHour))
    ) {
      return tcsError(c, "resource_exhausted", "event rate limit reached");
    }

    const listingId = `${scope}/${slug}`;
    if (!(await hasVisibleListingById(db, listingId))) {
      return tcsError(c, "not_found", `no listing ${scope}/${slug}`);
    }

    const dayUtc = utcDayString(now);
    const dedupKey = await sha256Hex(
      `${salt}\0signal-dedup\0${listingId}\0${event}\0${dayUtc}\0${ipHash}`,
    );
    const { recorded } = await recordListingSignalEvent(db, {
      listingId,
      event,
      dedupKey,
      now,
    });
    return c.json({ ok: true as const, recorded }, 202, {
      "cache-control": "no-store",
    });
  });

  app.get("/tcs/v2/listings/search", async (c: TcsContext) => {
    const rawQ = c.req.query("q");
    if (!rawQ || rawQ.trim() === "") {
      return tcsError(c, "invalid_argument", "`q` is required");
    }
    return tcsError(
      c,
      "not_implemented",
      "TCS 2.0 search is not implemented; use indexed listing facets",
    );
  });

  app.get("/tcs/v2/listings/:scope/:slug", async (c: TcsContext) => {
    const scope = c.req.param("scope");
    const slug = c.req.param("slug");
    if (!scope || !slug) return tcsError(c, "not_found", "missing scope/slug");
    const parsedInclude = parseV2Include(c);
    if (!parsedInclude.ok) return parsedInclude.response;
    const listing = await getListingByScopeSlugV2(resolveDb(c), scope, slug, {
      include: parsedInclude.include,
    });
    if (!listing)
      return tcsError(c, "not_found", `no listing ${scope}/${slug}`);
    return c.json(listing);
  });

  app.get("/tcs/v2/listings/:scope/:slug/readme", async (c: TcsContext) => {
    const scope = c.req.param("scope");
    const slug = c.req.param("slug");
    if (!scope || !slug) return tcsError(c, "not_found", "missing scope/slug");
    const parsedInclude = parseV2Include(c);
    if (!parsedInclude.ok) return parsedInclude.response;
    const listing = await getListingByScopeSlugV2(resolveDb(c), scope, slug, {
      include: parsedInclude.include,
    });
    if (!listing)
      return tcsError(c, "not_found", `no listing ${scope}/${slug}`);
    const cacheKey = readmeV2CacheKey(listing.source);
    if (c.env.KV) {
      const cached = await c.env.KV.get(cacheKey);
      if (cached === "none") return tcsError(c, "not_found", "no README");
      if (cached) {
        return c.json(JSON.parse(cached) as unknown, 200, {
          "cache-control": "public, max-age=600",
        });
      }
    }
    const readme = await fetchListingReadmeV2(listing.source);
    if (c.env.KV) {
      await c.env.KV.put(cacheKey, readme ? JSON.stringify(readme) : "none", {
        expirationTtl: readme ? 3_600 : 120,
      });
    }
    if (!readme) return tcsError(c, "not_found", "no README");
    return c.json(readme, 200, { "cache-control": "public, max-age=600" });
  });

  app.get("/tcs/v2/listings/:id", async (c: TcsContext) => {
    const id = c.req.param("id");
    if (!id) return tcsError(c, "not_found", "missing listing id");
    const parsedInclude = parseV2Include(c);
    if (!parsedInclude.ok) return parsedInclude.response;
    const listing = await getListingByIdV2(resolveDb(c), id, {
      include: parsedInclude.include,
    });
    if (!listing) return tcsError(c, "not_found", `no listing with id ${id}`);
    return c.json(listing);
  });

  return app;
}
