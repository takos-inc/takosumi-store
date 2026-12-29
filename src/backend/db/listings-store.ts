import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  lt,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import type { StoreDb } from "./client.ts";
import { listings, type ListingInsert, type ListingRow } from "./schema.ts";
import {
  canonicalGitUrl,
  canonicalModulePath,
  type ValidatedListing,
  type ValidatedListingV2,
} from "../lib/listing-validate.ts";
import type { Publisher } from "./publishers-store.ts";
import { decodeCursor, encodeCursor } from "../lib/cursor.ts";
import { rankListings } from "../lib/ranking.ts";
import { listRecentDailySignals } from "./signals-store.ts";
import type { Listing } from "../../../spec/listing.ts";
import type { ListingV2 } from "../../../spec/v2/listing.ts";
import type {
  ListListingsQuery,
  ListingsPage,
  ListSort,
  Locale,
} from "../../../spec/api.ts";
import {
  DEFAULT_PAGE_LIMIT,
  MAX_PAGE_LIMIT,
} from "../../../spec/pagination.ts";
import type {
  ListListingsV2Query,
  ListingsPageV2,
} from "../../../spec/v2/api.ts";

// ---------------------------------------------------------------------------
// Row <-> wire mapping
// ---------------------------------------------------------------------------

function storedModulePath(path: string): string {
  return path === "." ? "" : path;
}

function parseJsonArray<T>(value: string | null): readonly T[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

export function rowToListing(row: ListingRow): Listing {
  const git = canonicalGitUrl(row.git);
  const path = canonicalModulePath(row.path);
  if (!git || path === undefined) {
    throw new Error("stored listing source is not canonicalizable");
  }
  const badges = parseJsonArray<string>(row.badges);
  return {
    id: row.id,
    scope: row.scope,
    slug: row.slug,
    source: {
      git,
      path,
    },
    kind: row.kind as Listing["kind"],
    surface: row.surface as Listing["surface"],
    provider: row.provider,
    category: row.category,
    tags: parseJsonArray<string>(row.tags),
    suggestedName: row.suggestedName,
    name: { ja: row.nameJa, en: row.nameEn },
    description: { ja: row.descriptionJa, en: row.descriptionEn },
    badge: { ja: row.badgeJa, en: row.badgeEn },
    ...(row.iconUrl ? { iconUrl: row.iconUrl } : {}),
    ...(row.publisherHandle
      ? {
          publisher: {
            handle: row.publisherHandle,
            ...(row.publisherDisplayName
              ? { displayName: row.publisherDisplayName }
              : {}),
          },
        }
      : {}),
    ...(badges.length > 0 ? { badges } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * Project one stored row to the TCS 2.0 wire shape. A stored module path names
 * the one module this listing is about, which is the piece of install-relevant
 * context only the catalog knows. It stays optional: the repository root is
 * the v2 default, so a row that reviews the root module emits the same source
 * tuple as a URL-only listing.
 */
const IN_DEVELOPMENT_BADGE = {
  ja: "開発中",
  en: "In development",
} as const;

export type ListingStatus = "visible" | "in_development" | "hidden";
export type StoredListingStatus =
  | ListingStatus
  | "hidden_in_development"
  | "moderated_hidden"
  | "moderated_hidden_in_development";

export function isModeratedListingStatus(status: string): boolean {
  return (
    status === "moderated_hidden" ||
    status === "moderated_hidden_in_development"
  );
}

export function isHiddenListingStatus(status: string): boolean {
  return (
    status === "hidden" ||
    status === "hidden_in_development" ||
    isModeratedListingStatus(status)
  );
}

export function normalizeListingStatus(status: string): ListingStatus {
  if (isHiddenListingStatus(status)) {
    return "hidden";
  }
  if (status === "in_development") return "in_development";
  return "visible";
}

export function rowToListingV2(row: ListingRow): ListingV2 {
  const git = canonicalGitUrl(row.gitIdentity || row.git);
  const path = canonicalModulePath(row.path);
  if (!git || path === undefined) {
    throw new Error("stored listing source is not canonicalizable");
  }
  const storedBadges = parseJsonArray<string>(row.badges);
  const isInDevelopment = row.status === "in_development";
  const badges = isInDevelopment
    ? storedBadges.includes("in_development")
      ? storedBadges
      : [...storedBadges, "in_development"]
    : storedBadges;
  return {
    id: row.id,
    scope: row.scope,
    slug: row.slug,
    // Empty storage means repository-only discovery. The official loader may
    // retain an explicit dot only when its curated manifest reviewed the root
    // module; third-party rows with an unknown path remain URL-only.
    source:
      row.path === "."
        ? { git, path: "." }
        : path === "."
          ? { git }
          : { git, path },
    ...(row.category ? { category: row.category } : {}),
    ...(parseJsonArray<string>(row.tags).length > 0
      ? { tags: parseJsonArray<string>(row.tags) }
      : {}),
    suggestedName: row.suggestedName,
    name: { ja: row.nameJa, en: row.nameEn },
    description: { ja: row.descriptionJa, en: row.descriptionEn },
    badge: isInDevelopment
      ? IN_DEVELOPMENT_BADGE
      : { ja: row.badgeJa, en: row.badgeEn },
    ...(row.iconUrl ? { iconUrl: row.iconUrl } : {}),
    ...(row.publisherHandle
      ? {
          publisher: {
            handle: row.publisherHandle,
            ...(row.publisherDisplayName
              ? { displayName: row.publisherDisplayName }
              : {}),
          },
        }
      : {}),
    ...(badges.length > 0 ? { badges } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Build an insert row from a Listing (used by seed and publish). */
export function listingToInsert(listing: Listing): ListingInsert {
  const git = canonicalGitUrl(listing.source.git);
  const path = canonicalModulePath(listing.source.path ?? "");
  if (!git || path === undefined) {
    throw new Error("listing source is not canonicalizable");
  }
  return {
    id: listing.id,
    scope: listing.scope,
    slug: listing.slug,
    git,
    gitIdentity: git,
    path: storedModulePath(path),
    kind: listing.kind,
    surface: listing.surface,
    provider: listing.provider,
    category: listing.category,
    tags: JSON.stringify(listing.tags ?? []),
    suggestedName: listing.suggestedName,
    nameJa: listing.name.ja,
    nameEn: listing.name.en,
    descriptionJa: listing.description.ja,
    descriptionEn: listing.description.en,
    badgeJa: listing.badge.ja,
    badgeEn: listing.badge.en,
    iconUrl: listing.iconUrl ?? null,
    publisherId: null,
    publisherHandle: listing.publisher?.handle ?? null,
    publisherDisplayName: listing.publisher?.displayName ?? null,
    badges:
      listing.badges && listing.badges.length > 0
        ? JSON.stringify(listing.badges)
        : null,
    status: "visible",
    createdAt: listing.createdAt,
    updatedAt: listing.updatedAt,
  };
}

// ---------------------------------------------------------------------------
// Query planning
// ---------------------------------------------------------------------------

export function clampLimit(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_PAGE_LIMIT;
  const n = Math.floor(raw);
  if (n < 1) return 1;
  if (n > MAX_PAGE_LIMIT) return MAX_PAGE_LIMIT;
  return n;
}

interface SortPlan {
  readonly sortExpr: SQL;
  readonly direction: "asc" | "desc";
  readonly keyOf: (row: ListingRow) => string;
}

function buildSortPlan(sort: ListSort, locale: Locale): SortPlan {
  if (sort === "created") {
    return {
      sortExpr: sql`${listings.createdAt}`,
      direction: "desc",
      keyOf: (r) => r.createdAt,
    };
  }
  if (sort === "name") {
    const nameCol = locale === "ja" ? listings.nameJa : listings.nameEn;
    return {
      sortExpr: sql`lower(${nameCol})`,
      direction: "asc",
      keyOf: (r) => (locale === "ja" ? r.nameJa : r.nameEn).toLowerCase(),
    };
  }
  return {
    sortExpr: sql`${listings.updatedAt}`,
    direction: "desc",
    keyOf: (r) => r.updatedAt,
  };
}

function keysetPredicate(
  plan: SortPlan,
  k: string,
  id: string,
): SQL | undefined {
  const { sortExpr, direction } = plan;
  if (direction === "desc") {
    return or(lt(sortExpr, k), and(eq(sortExpr, k), lt(listings.id, id)));
  }
  return or(gt(sortExpr, k), and(eq(sortExpr, k), gt(listings.id, id)));
}

function searchPredicate(q: string): SQL | undefined {
  const needle = q.trim().toLowerCase();
  if (!needle) return undefined;
  const cols = [
    listings.nameJa,
    listings.nameEn,
    listings.descriptionJa,
    listings.descriptionEn,
    listings.provider,
    listings.category,
    listings.tags,
    listings.suggestedName,
  ];
  return or(...cols.map((col) => sql`instr(lower(${col}), ${needle}) > 0`));
}

interface QueryOptions extends ListListingsQuery {
  readonly q?: string;
}

/**
 * Core listing query: visible rows, optional filters + search, keyset paging.
 * Returns the page plus a `cursorError` flag when the supplied cursor was
 * malformed (the route maps that to 400 invalid_argument).
 */
export async function queryListings(
  db: StoreDb,
  opts: QueryOptions,
): Promise<{ page: ListingsPage; cursorError: boolean }> {
  const limit = clampLimit(opts.limit);
  const sort: ListSort = opts.sort ?? "updated";
  const locale: Locale = opts.locale ?? "en";
  const plan = buildSortPlan(sort, locale);

  const conditions: (SQL | undefined)[] = [eq(listings.status, "visible")];
  if (opts.category) conditions.push(eq(listings.category, opts.category));
  if (opts.tag) {
    // Tags are a JSON string array; match the quoted, normalized element so
    // "social" doesn't also match "social-network".
    const needle = JSON.stringify(opts.tag.trim().toLowerCase());
    conditions.push(sql`instr(lower(${listings.tags}), ${needle}) > 0`);
  }
  if (opts.kind) conditions.push(eq(listings.kind, opts.kind));
  if (opts.provider) conditions.push(eq(listings.provider, opts.provider));
  if (opts.surface) conditions.push(eq(listings.surface, opts.surface));
  if (opts.scope) conditions.push(eq(listings.scope, opts.scope));
  if (opts.q !== undefined) conditions.push(searchPredicate(opts.q));

  let cursorError = false;
  if (opts.cursor) {
    const decoded = decodeCursor(opts.cursor);
    if (!decoded || isRecommendedCursorKey(decoded.k)) {
      cursorError = true;
    } else {
      conditions.push(keysetPredicate(plan, decoded.k, decoded.id));
    }
  }
  if (cursorError) {
    return { page: { items: [] }, cursorError: true };
  }

  const where = and(...conditions.filter((c): c is SQL => c !== undefined));
  const orderBy =
    plan.direction === "desc"
      ? [desc(plan.sortExpr), desc(listings.id)]
      : [asc(plan.sortExpr), asc(listings.id)];

  const rows = (await db
    .select()
    .from(listings)
    .where(where)
    .orderBy(...orderBy)
    .limit(limit + 1)) as ListingRow[];

  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const items = pageRows.map(rowToListing);

  let nextCursor: string | undefined;
  if (hasMore && pageRows.length > 0) {
    const last = pageRows[pageRows.length - 1]!;
    nextCursor = encodeCursor({ k: plan.keyOf(last), id: last.id });
  }

  return {
    page: nextCursor ? { items, nextCursor } : { items },
    cursorError: false,
  };
}

// ---------------------------------------------------------------------------
// TCS 2.0 projection
// ---------------------------------------------------------------------------

type QueryListingsV2Options = ListListingsV2Query;

const RECOMMENDED_CURSOR_PREFIX_RE = /^rec:/u;
const RECOMMENDED_CURSOR_RE = /^rec:(0|[1-9][0-9]*)$/u;
const MAX_RECOMMENDED_CANDIDATES = 500;

function isRecommendedCursorKey(key: string): boolean {
  return RECOMMENDED_CURSOR_PREFIX_RE.test(key);
}

function parseRecommendedCursor(raw: string): number | null {
  const decoded = decodeCursor(raw);
  if (!decoded) return null;
  const match = RECOMMENDED_CURSOR_RE.exec(decoded.k);
  if (!match) return null;
  const offset = Number(match[1]);
  return Number.isSafeInteger(offset) &&
    offset >= 0 &&
    offset < MAX_RECOMMENDED_CANDIDATES
    ? offset
    : null;
}

function v2StatusPredicate(include?: "in_development"): SQL {
  if (include === "in_development") {
    return inArray(listings.status, ["visible", "in_development"]);
  }
  return eq(listings.status, "visible");
}

/** v2 list query with indexed Git identity, keyset paging, and `sort=recommended`. */
export async function queryListingsV2(
  db: StoreDb,
  opts: QueryListingsV2Options,
  now: Date = new Date(),
): Promise<{ page: ListingsPageV2; cursorError: boolean }> {
  const sort = opts.sort ?? "updated";
  const limit = clampLimit(opts.limit);
  const conditions: (SQL | undefined)[] = [v2StatusPredicate(opts.include)];
  if (opts.category) conditions.push(eq(listings.category, opts.category));
  if (opts.scope) conditions.push(eq(listings.scope, opts.scope));

  if (sort === "recommended") {
    let offset = 0;
    if (opts.cursor) {
      const parsedOffset = parseRecommendedCursor(opts.cursor);
      if (parsedOffset === null) {
        return { page: { items: [] }, cursorError: true };
      }
      offset = parsedOffset;
    }
    const where = and(
      ...conditions.filter(
        (condition): condition is SQL => condition !== undefined,
      ),
    );
    const rows = (await db
      .select()
      .from(listings)
      .where(where)
      .orderBy(desc(listings.updatedAt), asc(listings.id))
      .limit(MAX_RECOMMENDED_CANDIDATES)) as ListingRow[];
    if (rows.length === 0) {
      return { page: { items: [] }, cursorError: false };
    }
    const signals = await listRecentDailySignals(db, now);
    const toRankable = (row: ListingRow) => ({
      id: row.id,
      category: row.category,
      iconUrl: row.iconUrl,
      descriptionJa: row.descriptionJa,
      descriptionEn: row.descriptionEn,
      badges: parseJsonArray<string>(row.badges),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      row,
    });
    const visibleRankables: ReturnType<typeof toRankable>[] = [];
    const inDevRankables: ReturnType<typeof toRankable>[] = [];
    for (const row of rows) {
      if (row.status === "in_development") {
        inDevRankables.push(toRankable(row));
      } else {
        visibleRankables.push(toRankable(row));
      }
    }
    // Always rank installable (`visible`) listings before `in_development`
    // listings so unlaunchable entries never outrank ready apps.
    const ranked = [
      ...rankListings(visibleRankables, signals, now),
      ...(inDevRankables.length > 0
        ? rankListings(inDevRankables, signals, now)
        : []),
    ];
    const pageRanked = ranked.slice(offset, offset + limit);
    const items = pageRanked.map((entry) => rowToListingV2(entry.item.row));
    const nextOffset = offset + pageRanked.length;
    if (nextOffset >= ranked.length || pageRanked.length === 0) {
      return { page: { items }, cursorError: false };
    }
    const last = pageRanked[pageRanked.length - 1]!;
    return {
      page: {
        items,
        nextCursor: encodeCursor({
          k: `rec:${nextOffset}`,
          id: last.item.id,
        }),
      },
      cursorError: false,
    };
  }

  const locale = opts.locale ?? "en";
  const plan = buildSortPlan(sort, locale);
  let cursorError = false;
  if (opts.cursor) {
    const decoded = decodeCursor(opts.cursor);
    if (!decoded || isRecommendedCursorKey(decoded.k)) cursorError = true;
    else conditions.push(keysetPredicate(plan, decoded.k, decoded.id));
  }
  if (cursorError) return { page: { items: [] }, cursorError: true };
  const where = and(
    ...conditions.filter(
      (condition): condition is SQL => condition !== undefined,
    ),
  );
  const orderBy =
    plan.direction === "desc"
      ? [desc(plan.sortExpr), desc(listings.id)]
      : [asc(plan.sortExpr), asc(listings.id)];
  const rows = (await db
    .select()
    .from(listings)
    .where(where)
    .orderBy(...orderBy)
    .limit(limit + 1)) as ListingRow[];
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const items = pageRows.map(rowToListingV2);
  if (!hasMore || pageRows.length === 0) {
    return { page: { items }, cursorError: false };
  }
  const last = pageRows[pageRows.length - 1]!;
  return {
    page: {
      items,
      nextCursor: encodeCursor({ k: plan.keyOf(last), id: last.id }),
    },
    cursorError: false,
  };
}

/** True when a listing exists and has public `visible` status. */
export async function hasVisibleListingById(
  db: StoreDb,
  id: string,
): Promise<boolean> {
  const rows = (await db
    .select({ id: listings.id })
    .from(listings)
    .where(and(eq(listings.id, id), eq(listings.status, "visible")))
    .limit(1)) as { id: string }[];
  return rows.length > 0;
}

/** Public report targets include opt-in development listings, but never hidden rows. */
export async function hasPublicReportableListingById(
  db: StoreDb,
  id: string,
): Promise<boolean> {
  const rows = await db
    .select({ id: listings.id })
    .from(listings)
    .where(
      and(
        eq(listings.id, id),
        inArray(listings.status, ["visible", "in_development"]),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

/** v2 detail lookup; the migration's unique Git index prevents ambiguity. */
export async function getListingByIdV2(
  db: StoreDb,
  id: string,
  opts: { readonly include?: "in_development" } = {},
): Promise<ListingV2 | null> {
  const rows = (await db
    .select()
    .from(listings)
    .where(and(eq(listings.id, id), v2StatusPredicate(opts.include)))
    .limit(1)) as ListingRow[];
  const row = rows[0];
  return row ? rowToListingV2(row) : null;
}

export function getListingByScopeSlugV2(
  db: StoreDb,
  scope: string,
  slug: string,
  opts: { readonly include?: "in_development" } = {},
): Promise<ListingV2 | null> {
  return getListingByIdV2(db, `${scope}/${slug}`, opts);
}

export async function getListingById(
  db: StoreDb,
  id: string,
): Promise<Listing | null> {
  const rows = (await db
    .select()
    .from(listings)
    .where(and(eq(listings.id, id), eq(listings.status, "visible")))
    .limit(1)) as ListingRow[];
  const row = rows[0];
  return row ? rowToListing(row) : null;
}

/** Canonical get by `scope/slug` (visible only). */
export function getListingByScopeSlug(
  db: StoreDb,
  scope: string,
  slug: string,
): Promise<Listing | null> {
  return getListingById(db, `${scope}/${slug}`);
}

/** True when a slug is already used (any status) within a scope. */
export async function slugTakenInScope(
  db: StoreDb,
  scope: string,
  slug: string,
): Promise<boolean> {
  const rows = (await db
    .select({ id: listings.id })
    .from(listings)
    .where(and(eq(listings.scope, scope), eq(listings.slug, slug)))
    .limit(1)) as { id: string }[];
  return rows.length > 0;
}

/** Count every row in a scope. Hidden rows still consume ownership quota. */
export async function countListingsInScope(
  db: StoreDb,
  scope: string,
): Promise<number> {
  const rows = (await db
    .select({ c: sql<number>`count(*)` })
    .from(listings)
    .where(eq(listings.scope, scope))) as {
    c: number;
  }[];
  return Number(rows[0]?.c ?? 0);
}

/** Count every row owned by a publisher across all scopes and statuses. */
export async function countListingsByPublisher(
  db: StoreDb,
  publisherId: string,
): Promise<number> {
  const rows = (await db
    .select({ c: sql<number>`count(*)` })
    .from(listings)
    .where(eq(listings.publisherId, publisherId))) as {
    c: number;
  }[];
  return Number(rows[0]?.c ?? 0);
}

// ---------------------------------------------------------------------------
// Facet counts (ServerInfo)
// ---------------------------------------------------------------------------

export interface FacetCounts {
  readonly total: number;
  readonly categories: readonly { key: string; count: number }[];
  readonly kinds: readonly { key: string; count: number }[];
  readonly providers: readonly { key: string; count: number }[];
}

export async function facetCounts(db: StoreDb): Promise<FacetCounts> {
  const visible = eq(listings.status, "visible");
  const countExpr = sql<number>`count(*)`;

  const totalRows = (await db
    .select({ c: countExpr })
    .from(listings)
    .where(visible)) as { c: number }[];

  const byCategory = (await db
    .select({ key: listings.category, count: countExpr })
    .from(listings)
    .where(visible)
    .groupBy(listings.category)) as { key: string; count: number }[];

  const byKind = (await db
    .select({ key: listings.kind, count: countExpr })
    .from(listings)
    .where(visible)
    .groupBy(listings.kind)) as { key: string; count: number }[];

  const byProvider = (await db
    .select({ key: listings.provider, count: countExpr })
    .from(listings)
    .where(visible)
    .groupBy(listings.provider)) as { key: string; count: number }[];

  return {
    total: Number(totalRows[0]?.c ?? 0),
    categories: byCategory.map((r) => ({ key: r.key, count: Number(r.count) })),
    kinds: byKind.map((r) => ({ key: r.key, count: Number(r.count) })),
    providers: byProvider.map((r) => ({ key: r.key, count: Number(r.count) })),
  };
}

export interface FacetCountsV2 {
  readonly total: number;
  readonly categories: readonly { key: string; count: number }[];
}

/** Facets for v2's unique, visible repository URLs only. */
export async function facetCountsV2(db: StoreDb): Promise<FacetCountsV2> {
  const visible = eq(listings.status, "visible");
  const countExpr = sql<number>`count(*)`;
  const totalRows = (await db
    .select({ c: countExpr })
    .from(listings)
    .where(visible)) as { c: number }[];
  const byCategory = (await db
    .select({ key: listings.category, count: countExpr })
    .from(listings)
    .where(visible)
    .groupBy(listings.category)) as { key: string; count: number }[];
  return {
    total: Number(totalRows[0]?.c ?? 0),
    categories: byCategory.map((row) => ({
      key: row.key || "general",
      count: Number(row.count),
    })),
  };
}

/** Insert listings, ignoring rows whose stored source tuple already exists. */
export async function insertListingsIgnoreConflict(
  db: StoreDb,
  rows: readonly Listing[],
): Promise<void> {
  for (const listing of rows) {
    await db
      .insert(listings)
      .values(listingToInsert(listing))
      .onConflictDoNothing();
  }
}

// ---------------------------------------------------------------------------
// Write / ownership / moderation (official implementation)
// ---------------------------------------------------------------------------

/** Fetch a row by id regardless of status (for owner / moderator ops). */
export async function getListingRow(
  db: StoreDb,
  id: string,
): Promise<ListingRow | null> {
  const rows = (await db
    .select()
    .from(listings)
    .where(eq(listings.id, id))
    .limit(1)) as ListingRow[];
  return rows[0] ?? null;
}

async function findBySource(
  db: StoreDb,
  git: string,
  path: string,
  excludeId?: string,
): Promise<ListingRow | null> {
  const conditions = [
    eq(listings.gitIdentity, git),
    path === "."
      ? inArray(listings.path, ["", "."])
      : eq(listings.path, storedModulePath(path)),
  ];
  if (excludeId) conditions.push(sql`${listings.id} != ${excludeId}`);
  const rows = (await db
    .select()
    .from(listings)
    .where(and(...conditions))
    .limit(1)) as ListingRow[];
  return rows[0] ?? null;
}

function v2CoreToLegacy(core: ValidatedListingV2): ValidatedListing {
  return {
    source: { git: core.source.git, path: core.source.path ?? "." },
    kind: "worker",
    surface: "service",
    provider: "catalog",
    category: core.category,
    tags: core.tags,
    suggestedName: core.suggestedName,
    name: core.name,
    description: core.description,
    badge: core.badge,
    ...(core.iconUrl ? { iconUrl: core.iconUrl } : {}),
  };
}

async function findByCanonicalGit(
  db: StoreDb,
  git: string,
  excludeId?: string,
): Promise<ListingRow | null> {
  const canonical = canonicalGitUrl(git);
  if (!canonical) return null;
  const conditions = [eq(listings.gitIdentity, canonical)];
  if (excludeId) conditions.push(sql`${listings.id} != ${excludeId}`);
  const rows = (await db
    .select()
    .from(listings)
    .where(and(...conditions))
    .limit(1)) as ListingRow[];
  return rows[0] ?? null;
}

function coreToInsert(
  id: string,
  scope: string,
  slug: string,
  core: ValidatedListing,
  publisher: Publisher,
  now: string,
): ListingInsert {
  return {
    id,
    scope,
    slug,
    git: core.source.git,
    gitIdentity: core.source.git,
    path: storedModulePath(core.source.path),
    kind: core.kind,
    surface: core.surface,
    provider: core.provider,
    category: core.category,
    tags: JSON.stringify(core.tags),
    suggestedName: core.suggestedName,
    nameJa: core.name.ja,
    nameEn: core.name.en,
    descriptionJa: core.description.ja,
    descriptionEn: core.description.en,
    badgeJa: core.badge.ja,
    badgeEn: core.badge.en,
    iconUrl: core.iconUrl ?? null,
    publisherId: publisher.id,
    publisherHandle: publisher.handle,
    publisherDisplayName: publisher.displayName,
    badges: null,
    status: "visible",
    createdAt: now,
    updatedAt: now,
  };
}

export async function createListing(
  db: StoreDb,
  input: {
    id: string;
    scope: string;
    slug: string;
    core: ValidatedListing;
    publisher: Publisher;
    now: Date;
    maxListingsInScope: number;
  },
): Promise<
  { ok: true; listing: Listing } | { ok: false; reason: "conflict" | "quota" }
> {
  const row = coreToInsert(
    input.id,
    input.scope,
    input.slug,
    input.core,
    input.publisher,
    input.now.toISOString(),
  );
  const max = Math.max(1, Math.floor(input.maxListingsInScope));
  const inserted = await db.all<{ id: string }>(sql`
    INSERT INTO listings (
      id, scope, slug, git, git_identity, path, kind, surface, provider, category, tags,
      suggested_name, name_ja, name_en, description_ja, description_en,
      badge_ja, badge_en, icon_url, publisher_id, publisher_handle,
      publisher_display_name, badges, status, created_at, updated_at
    )
    SELECT
      ${row.id}, ${row.scope}, ${row.slug}, ${row.git}, ${row.gitIdentity}, ${row.path},
      ${row.kind}, ${row.surface}, ${row.provider}, ${row.category}, ${row.tags},
      ${row.suggestedName}, ${row.nameJa}, ${row.nameEn}, ${row.descriptionJa},
      ${row.descriptionEn}, ${row.badgeJa}, ${row.badgeEn}, ${row.iconUrl},
      ${row.publisherId}, ${row.publisherHandle}, ${row.publisherDisplayName},
      ${row.badges}, ${row.status}, ${row.createdAt}, ${row.updatedAt}
    WHERE (
      SELECT count(*) FROM listings
      WHERE publisher_id = ${row.publisherId}
         OR scope = ${input.scope}
    ) < ${max}
      AND NOT EXISTS (
        SELECT 1 FROM listings foreign_scope
        WHERE foreign_scope.scope = ${input.scope}
          AND (foreign_scope.publisher_id IS NULL OR foreign_scope.publisher_id != ${row.publisherId})
      )
    ON CONFLICT DO NOTHING
    RETURNING id
  `);
  if (inserted.length !== 1) {
    const [publisherCount, scopeCount] = await Promise.all([
      countListingsByPublisher(db, input.publisher.id),
      countListingsInScope(db, input.scope),
    ]);
    return {
      ok: false,
      reason: publisherCount >= max || scopeCount >= max ? "quota" : "conflict",
    };
  }
  const created = await getListingRow(db, input.id);
  if (!created) throw new Error("created listing disappeared");
  return { ok: true, listing: rowToListing(created) };
}

/**
 * Create a v2 listing. The `NOT EXISTS` predicate makes Git-URL identity
 * atomic even while the legacy `(git,path)` unique index remains in place.
 */
export async function createListingV2(
  db: StoreDb,
  input: {
    id: string;
    scope: string;
    slug: string;
    core: ValidatedListingV2;
    publisher: Publisher;
    now: Date;
    maxListingsInScope: number;
  },
): Promise<
  { ok: true; listing: ListingV2 } | { ok: false; reason: "conflict" | "quota" }
> {
  const row = coreToInsert(
    input.id,
    input.scope,
    input.slug,
    v2CoreToLegacy(input.core),
    input.publisher,
    input.now.toISOString(),
  );
  const max = Math.max(1, Math.floor(input.maxListingsInScope));
  const inserted = await db.all<{ id: string }>(sql`
    INSERT INTO listings (
      id, scope, slug, git, git_identity, path, kind, surface, provider, category, tags,
      suggested_name, name_ja, name_en, description_ja, description_en,
      badge_ja, badge_en, icon_url, publisher_id, publisher_handle,
      publisher_display_name, badges, status, created_at, updated_at
    )
    SELECT
      ${row.id}, ${row.scope}, ${row.slug}, ${row.git}, ${row.gitIdentity}, ${row.path},
      ${row.kind}, ${row.surface}, ${row.provider}, ${row.category}, ${row.tags},
      ${row.suggestedName}, ${row.nameJa}, ${row.nameEn}, ${row.descriptionJa},
      ${row.descriptionEn}, ${row.badgeJa}, ${row.badgeEn}, ${row.iconUrl},
      ${row.publisherId}, ${row.publisherHandle}, ${row.publisherDisplayName},
      ${row.badges}, ${row.status}, ${row.createdAt}, ${row.updatedAt}
    WHERE (
      SELECT count(*) FROM listings
      WHERE publisher_id = ${row.publisherId}
         OR scope = ${input.scope}
    ) < ${max}
      AND NOT EXISTS (
        SELECT 1 FROM listings foreign_scope
        WHERE foreign_scope.scope = ${input.scope}
          AND (foreign_scope.publisher_id IS NULL OR foreign_scope.publisher_id != ${row.publisherId})
      )
      AND NOT EXISTS (
        SELECT 1 FROM listings existing
        WHERE existing.git_identity = ${row.gitIdentity}
      )
    ON CONFLICT DO NOTHING
    RETURNING id
  `);
  if (inserted.length !== 1) {
    const [publisherCount, scopeCount] = await Promise.all([
      countListingsByPublisher(db, input.publisher.id),
      countListingsInScope(db, input.scope),
    ]);
    return {
      ok: false,
      reason: publisherCount >= max || scopeCount >= max ? "quota" : "conflict",
    };
  }
  const created = await getListingRow(db, input.id);
  if (!created) throw new Error("created v2 listing disappeared");
  return { ok: true, listing: rowToListingV2(created) };
}

export type OwnerUpdateOutcome =
  "updated" | "moderated" | "in_development_source_locked" | "conflict";

export async function updateListingCore(
  db: StoreDb,
  input: {
    id: string;
    expectedPublisherId: string;
    core: ValidatedListing;
    now: Date;
  },
): Promise<OwnerUpdateOutcome> {
  const { core } = input;
  if (await findBySource(db, core.source.git, core.source.path, input.id)) {
    throw new Error("source_conflict");
  }
  const changed = await db
    .update(listings)
    .set({
      git: core.source.git,
      gitIdentity: core.source.git,
      path: storedModulePath(core.source.path),
      kind: core.kind,
      surface: core.surface,
      provider: core.provider,
      category: core.category,
      tags: JSON.stringify(core.tags),
      suggestedName: core.suggestedName,
      nameJa: core.name.ja,
      nameEn: core.name.en,
      descriptionJa: core.description.ja,
      descriptionEn: core.description.en,
      badgeJa: core.badge.ja,
      badgeEn: core.badge.en,
      iconUrl: core.iconUrl ?? null,
      updatedAt: input.now.toISOString(),
    })
    .where(
      and(
        eq(listings.id, input.id),
        eq(listings.publisherId, input.expectedPublisherId),
        sql`${listings.status} NOT IN ('moderated_hidden', 'moderated_hidden_in_development')`,
        sql`(${listings.status} NOT IN ('in_development', 'hidden_in_development') OR ${listings.gitIdentity} = ${core.source.git})`,
      ),
    )
    .returning({ id: listings.id });
  if (changed.length === 1) return "updated";
  const current = await getListingRow(db, input.id);
  if (current && current.publisherId === input.expectedPublisherId) {
    if (isModeratedListingStatus(current.status)) return "moderated";
    if (
      (current.status === "in_development" ||
        current.status === "hidden_in_development") &&
      current.gitIdentity !== core.source.git
    ) {
      return "in_development_source_locked";
    }
  }
  return "conflict";
}

/** Update v2 presentation metadata while preserving legacy internal path data. */
export async function updateListingV2Core(
  db: StoreDb,
  input: {
    id: string;
    expectedPublisherId: string;
    core: ValidatedListingV2;
    now: Date;
  },
): Promise<OwnerUpdateOutcome> {
  if (await findByCanonicalGit(db, input.core.source.git, input.id)) {
    throw new Error("source_conflict");
  }
  const changed = await db
    .update(listings)
    .set({
      git: input.core.source.git,
      gitIdentity: input.core.source.git,
      category: input.core.category,
      tags: JSON.stringify(input.core.tags),
      suggestedName: input.core.suggestedName,
      nameJa: input.core.name.ja,
      nameEn: input.core.name.en,
      descriptionJa: input.core.description.ja,
      descriptionEn: input.core.description.en,
      badgeJa: input.core.badge.ja,
      badgeEn: input.core.badge.en,
      iconUrl: input.core.iconUrl ?? null,
      updatedAt: input.now.toISOString(),
    })
    .where(
      and(
        eq(listings.id, input.id),
        eq(listings.publisherId, input.expectedPublisherId),
        sql`${listings.status} NOT IN ('moderated_hidden', 'moderated_hidden_in_development')`,
        sql`(${listings.status} NOT IN ('in_development', 'hidden_in_development') OR ${listings.gitIdentity} = ${input.core.source.git})`,
      ),
    )
    .returning({ id: listings.id });
  if (changed.length === 1) return "updated";
  const current = await getListingRow(db, input.id);
  if (current && current.publisherId === input.expectedPublisherId) {
    if (isModeratedListingStatus(current.status)) return "moderated";
    if (
      (current.status === "in_development" ||
        current.status === "hidden_in_development") &&
      current.gitIdentity !== input.core.source.git
    ) {
      return "in_development_source_locked";
    }
  }
  return "conflict";
}

export async function setListingStatus(
  db: StoreDb,
  id: string,
  status: StoredListingStatus,
  expectedPublisherId?: string,
): Promise<boolean> {
  // Moderation intentionally acts on the current listing independently of its
  // publisher. Owner routes always supply their authorized row's publisher.
  const changed = await db
    .update(listings)
    .set({ status })
    .where(
      and(
        eq(listings.id, id),
        expectedPublisherId === undefined
          ? undefined
          : eq(listings.publisherId, expectedPublisherId),
      ),
    )
    .returning({ id: listings.id });
  return changed.length === 1;
}

/**
 * Moderator-enforced takedown. Preserves whether the listing was previously
 * `in_development` so a subsequent moderator `/show` never promotes it to
 * `visible`, while locking out owner self-republish, edits, and deletion.
 */
export async function moderateHideListing(
  db: StoreDb,
  id: string,
): Promise<boolean> {
  const changed = await db
    .update(listings)
    .set({
      status: sql<string>`CASE WHEN ${listings.status} IN ('in_development', 'hidden_in_development', 'moderated_hidden_in_development') THEN 'moderated_hidden_in_development' ELSE 'moderated_hidden' END`,
    })
    .where(eq(listings.id, id))
    .returning({ id: listings.id });
  return changed.length === 1;
}

/**
 * Publisher-scoped hide: unlists an owner's listing while preserving
 * `in_development` as `hidden_in_development`, and refuses to overwrite a
 * moderator-hidden listing back into an owner-reversible state.
 */
export async function hideOwnerListing(
  db: StoreDb,
  id: string,
  expectedPublisherId: string,
): Promise<"updated" | "moderated" | "conflict"> {
  const changed = await db
    .update(listings)
    .set({
      status: sql<string>`CASE WHEN ${listings.status} IN ('in_development', 'hidden_in_development') THEN 'hidden_in_development' ELSE 'hidden' END`,
    })
    .where(
      and(
        eq(listings.id, id),
        eq(listings.publisherId, expectedPublisherId),
        sql`${listings.status} NOT IN ('moderated_hidden', 'moderated_hidden_in_development')`,
      ),
    )
    .returning({ id: listings.id });
  if (changed.length === 1) return "updated";
  const current = await getListingRow(db, id);
  if (
    current &&
    current.publisherId === expectedPublisherId &&
    isModeratedListingStatus(current.status)
  ) {
    return "moderated";
  }
  return "conflict";
}

/**
 * Hide a listing while preserving whether it was previously `in_development`
 * so a subsequent un-hide (`restoreHiddenListing`) restores its intended status
 * instead of promoting an `in_development` listing to `visible`.
 */
export async function hideListing(
  db: StoreDb,
  id: string,
  expectedPublisherId?: string,
): Promise<boolean> {
  if (expectedPublisherId !== undefined) {
    return (await hideOwnerListing(db, id, expectedPublisherId)) === "updated";
  }
  return moderateHideListing(db, id);
}

/**
 * Restore a hidden or moderator-hidden listing to its pre-hide availability
 * (`visible` or `in_development`) without ever promoting `in_development` to
 * `visible`.
 */
export async function restoreHiddenListing(
  db: StoreDb,
  id: string,
): Promise<ListingStatus | null> {
  const changed = (await db
    .update(listings)
    .set({
      status: sql<string>`CASE WHEN ${listings.status} IN ('in_development', 'hidden_in_development', 'moderated_hidden_in_development') THEN 'in_development' ELSE 'visible' END`,
    })
    .where(eq(listings.id, id))
    .returning({ status: listings.status })) as { status: string }[];
  if (changed.length !== 1) return null;
  return normalizeListingStatus(changed[0]!.status);
}

/**
 * Publisher-scoped visibility change: lets the current owner hide a listing
 * (preserving `in_development` as `hidden_in_development`) or republish a
 * self-hidden listing back to `visible`, while refusing moderator-hidden rows
 * and refusing to promote `in_development` / `hidden_in_development` rows.
 */
export async function setOwnerListingStatus(
  db: StoreDb,
  id: string,
  status: "visible" | "hidden",
  expectedPublisherId: string,
): Promise<"updated" | "moderated" | "forbidden_promotion" | "conflict"> {
  if (status === "hidden") {
    return hideOwnerListing(db, id, expectedPublisherId);
  }
  const changed = await db
    .update(listings)
    .set({ status: "visible" })
    .where(
      and(
        eq(listings.id, id),
        eq(listings.publisherId, expectedPublisherId),
        sql`${listings.status} NOT IN ('in_development', 'hidden_in_development', 'moderated_hidden', 'moderated_hidden_in_development')`,
      ),
    )
    .returning({ id: listings.id });
  if (changed.length === 1) return "updated";
  const current = await getListingRow(db, id);
  if (current && current.publisherId === expectedPublisherId) {
    if (isModeratedListingStatus(current.status)) {
      return "moderated";
    }
    if (
      current.status === "in_development" ||
      current.status === "hidden_in_development"
    ) {
      return "forbidden_promotion";
    }
  }
  return "conflict";
}

export async function setListingBadges(
  db: StoreDb,
  id: string,
  badges: readonly string[],
): Promise<void> {
  await db
    .update(listings)
    .set({ badges: badges.length > 0 ? JSON.stringify(badges) : null })
    .where(eq(listings.id, id));
}

export type OwnerHardDeleteOutcome =
  "deleted" | "moderated" | "in_development_locked" | "conflict";

/**
 * Hard-delete an owner's listing only when it is in a publisher-controlled
 * state (`visible` or self-`hidden`). Refuses moderator-hidden rows and
 * `in_development` / `hidden_in_development` rows so publishers cannot delete
 * and immediately re-publish a held repository as `visible`.
 */
export async function hardDeleteOwnerListing(
  db: StoreDb,
  id: string,
  expectedPublisherId: string,
): Promise<OwnerHardDeleteOutcome> {
  const changed = await db
    .delete(listings)
    .where(
      and(
        eq(listings.id, id),
        eq(listings.publisherId, expectedPublisherId),
        sql`${listings.status} IN ('visible', 'hidden')`,
      ),
    )
    .returning({ id: listings.id });
  if (changed.length === 1) return "deleted";
  const current = await getListingRow(db, id);
  if (current && current.publisherId === expectedPublisherId) {
    if (isModeratedListingStatus(current.status)) return "moderated";
    if (
      current.status === "in_development" ||
      current.status === "hidden_in_development"
    ) {
      return "in_development_locked";
    }
  }
  return "conflict";
}

export async function hardDeleteListing(
  db: StoreDb,
  id: string,
  expectedPublisherId: string,
): Promise<boolean> {
  return (
    (await hardDeleteOwnerListing(db, id, expectedPublisherId)) === "deleted"
  );
}

/** Count all live references before deleting a shared digest-addressed icon. */
export async function countListingIconReferences(
  db: StoreDb,
  iconUrl: string,
): Promise<number> {
  const rows = (await db
    .select({ c: sql<number>`count(*)` })
    .from(listings)
    .where(eq(listings.iconUrl, iconUrl))) as { c: number }[];
  return Number(rows[0]?.c ?? 0);
}

/** A publisher's own listing carries its (owner-only) visibility status. */
export type OwnedListing = Listing & {
  readonly status: ListingStatus;
  readonly moderated: boolean;
};

/** List a publisher's own listings (any status), newest first. */
export async function listOwnedListings(
  db: StoreDb,
  publisherId: string,
): Promise<OwnedListing[]> {
  const rows = (await db
    .select()
    .from(listings)
    .where(eq(listings.publisherId, publisherId))
    .orderBy(desc(listings.updatedAt), desc(listings.id))) as ListingRow[];
  return rows.map((row) => ({
    ...rowToListing(row),
    status: normalizeListingStatus(row.status),
    moderated: isModeratedListingStatus(row.status),
  }));
}

/** List a publisher's own rows projected through the v2 shape. */
export async function listOwnedListingsV2(
  db: StoreDb,
  publisherId: string,
): Promise<
  (ListingV2 & {
    readonly status: ListingStatus;
    readonly moderated: boolean;
  })[]
> {
  const rows = (await db
    .select()
    .from(listings)
    .where(eq(listings.publisherId, publisherId))
    .orderBy(desc(listings.updatedAt), desc(listings.id))) as ListingRow[];
  return rows.map((row) => ({
    ...rowToListingV2(row),
    status: normalizeListingStatus(row.status),
    moderated: isModeratedListingStatus(row.status),
  }));
}

export interface SitemapEntry {
  readonly scope: string;
  readonly slug: string;
  readonly updatedAt: string;
}

/** Bounded list of visible listings for `/sitemap.xml` (excludes hidden & in_development). */
export async function listSitemapEntries(
  db: StoreDb,
  limit = 5000,
): Promise<SitemapEntry[]> {
  const bounded = Math.max(1, Math.min(50_000, Math.floor(limit)));
  return (await db
    .select({
      scope: listings.scope,
      slug: listings.slug,
      updatedAt: listings.updatedAt,
    })
    .from(listings)
    .where(eq(listings.status, "visible"))
    .orderBy(desc(listings.updatedAt), asc(listings.id))
    .limit(bounded)) as SitemapEntry[];
}
