import { sql } from "drizzle-orm";
import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

/**
 * Listings table — one row per published Capsule pointer. Only discovery and
 * presentation fields from spec/listing.ts are stored. Version selection,
 * input forms, and output projection remain installer authority. The optional
 * repository-owned `.well-known/takosumi.json` install UX proposal is never a
 * Store listing column or read-API field.
 * `badges` is stored as JSON text. `publisherId` is nullable for seeded rows.
 *
 * Schema changes are authored as hand-written SQL under ../../../migrations and
 * mirrored here for drizzle query typing; drizzle-kit must never mutate the
 * canonical migrations.
 */
export const listings = sqliteTable(
  "listings",
  {
    id: text("id").primaryKey(),
    scope: text("scope").notNull().default(""),
    slug: text("slug").notNull().default(""),
    git: text("git").notNull(),
    /** Canonical URL identity used by the TCS 2.0 uniqueness boundary. */
    gitIdentity: text("git_identity").notNull().default(""),
    path: text("path").notNull().default(""),
    kind: text("kind").notNull(),
    surface: text("surface").notNull(),
    provider: text("provider").notNull(),
    category: text("category").notNull(),
    tags: text("tags").notNull().default("[]"),
    suggestedName: text("suggested_name").notNull(),
    nameJa: text("name_ja").notNull(),
    nameEn: text("name_en").notNull(),
    descriptionJa: text("description_ja").notNull().default(""),
    descriptionEn: text("description_en").notNull().default(""),
    badgeJa: text("badge_ja").notNull().default(""),
    badgeEn: text("badge_en").notNull().default(""),
    iconUrl: text("icon_url"),
    publisherId: text("publisher_id"),
    publisherHandle: text("publisher_handle"),
    publisherDisplayName: text("publisher_display_name"),
    badges: text("badges"),
    status: text("status").notNull().default("visible"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => ({
    sourceUnique: uniqueIndex("listings_source_unique").on(t.git, t.path),
    v2GitIdentityUnique: uniqueIndex("listings_v2_git_identity_unique").on(
      t.gitIdentity,
    ),
    v2VisibleUpdatedIdx: index("listings_v2_visible_updated_idx").on(
      t.status,
      t.updatedAt,
      t.id,
    ),
    v2VisibleCreatedIdx: index("listings_v2_visible_created_idx").on(
      t.status,
      t.createdAt,
      t.id,
    ),
    v2VisibleCategoryUpdatedIdx: index(
      "listings_v2_visible_category_updated_idx",
    ).on(t.status, t.category, t.updatedAt, t.id),
    v2VisibleCategoryCreatedIdx: index(
      "listings_v2_visible_category_created_idx",
    ).on(t.status, t.category, t.createdAt, t.id),
    v2VisibleScopeUpdatedIdx: index("listings_v2_visible_scope_updated_idx").on(
      t.status,
      t.scope,
      t.updatedAt,
      t.id,
    ),
    v2VisibleScopeCreatedIdx: index("listings_v2_visible_scope_created_idx").on(
      t.status,
      t.scope,
      t.createdAt,
      t.id,
    ),
    scopeIdx: index("listings_scope_idx").on(t.scope, t.slug),
    updatedIdx: index("listings_updated_idx").on(t.updatedAt, t.id),
    createdIdx: index("listings_created_idx").on(t.createdAt, t.id),
    categoryIdx: index("listings_category_idx").on(t.category),
    kindIdx: index("listings_kind_idx").on(t.kind),
    providerIdx: index("listings_provider_idx").on(t.provider),
  }),
);

export const SCHEMA_NOW = sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`;

export type ListingRow = typeof listings.$inferSelect;
export type ListingInsert = typeof listings.$inferInsert;

/**
 * Publishers — account-owned identities (official implementation only; the open
 * spec does not define how listings are created). One row per Takosumi Accounts
 * OIDC subject. `handle` is set on first login.
 */
export const publishers = sqliteTable("publishers", {
  id: text("id").primaryKey(),
  oidcSub: text("oidc_sub").notNull().unique(),
  handle: text("handle").unique(),
  displayName: text("display_name"),
  email: text("email"),
  role: text("role").notNull().default("publisher"),
  followedServers: text("followed_servers").notNull().default("[]"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

/**
 * Sessions — httpOnly cookie sessions. `id` is a salted hash of the opaque
 * cookie token (the raw token is never stored), so a DB read can't reconstruct
 * a live cookie.
 */
export const sessions = sqliteTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    publisherId: text("publisher_id").notNull(),
    expiresAt: text("expires_at").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (t) => ({
    publisherIdx: index("sessions_publisher_idx").on(t.publisherId),
  }),
);

/** Reports — lightweight moderation queue. */
export const reports = sqliteTable(
  "reports",
  {
    id: text("id").primaryKey(),
    listingId: text("listing_id").notNull(),
    reporterKey: text("reporter_key").notNull(),
    reasonDigest: text("reason_digest").notNull().default(""),
    reason: text("reason").notNull(),
    status: text("status").notNull().default("open"),
    createdAt: text("created_at").notNull(),
  },
  (t) => ({
    listingIdx: index("reports_listing_idx").on(t.listingId),
    statusIdx: index("reports_status_idx").on(t.status),
  }),
);

/** Atomic fixed-window counters for anonymous/authenticated report abuse. */
export const reportRateLimits = sqliteTable(
  "report_rate_limits",
  {
    reporterKey: text("reporter_key").notNull(),
    bucketStart: text("bucket_start").notNull(),
    count: integer("count").notNull(),
  },
  (t) => ({
    primary: primaryKey({
      columns: [t.reporterKey, t.bucketStart],
      name: "report_rate_limits_pk",
    }),
  }),
);

/** Daily aggregated anonymous engagement signals for algorithmic ranking. */
export const listingSignalDaily = sqliteTable(
  "listing_signal_daily",
  {
    listingId: text("listing_id").notNull(),
    dayUtc: text("day_utc").notNull(),
    views: integer("views").notNull().default(0),
    installStarts: integer("install_starts").notNull().default(0),
  },
  (t) => ({
    primary: primaryKey({
      columns: [t.listingId, t.dayUtc],
      name: "listing_signal_daily_pk",
    }),
    dayIdx: index("listing_signal_daily_day_idx").on(t.dayUtc, t.listingId),
  }),
);

/** Short-lived salted deduplication keys (at most 1 event/viewer/day/type). */
export const listingSignalDedup = sqliteTable(
  "listing_signal_dedup",
  {
    dedupKey: text("dedup_key").primaryKey(),
    dayUtc: text("day_utc").notNull(),
  },
  (t) => ({
    dayIdx: index("listing_signal_dedup_day_idx").on(t.dayUtc),
  }),
);

/** Atomic fixed-window counters against signal ingestion burst abuse. */
export const listingSignalRateLimits = sqliteTable(
  "listing_signal_rate_limits",
  {
    viewerHash: text("viewer_hash").notNull(),
    bucketStart: text("bucket_start").notNull(),
    count: integer("count").notNull(),
  },
  (t) => ({
    primary: primaryKey({
      columns: [t.viewerHash, t.bucketStart],
      name: "listing_signal_rate_limits_pk",
    }),
    bucketIdx: index("listing_signal_rate_limits_bucket_idx").on(t.bucketStart),
  }),
);

export type PublisherRow = typeof publishers.$inferSelect;
export type PublisherInsert = typeof publishers.$inferInsert;
export type SessionRow = typeof sessions.$inferSelect;
export type ReportRow = typeof reports.$inferSelect;
export type ListingSignalDailyRow = typeof listingSignalDaily.$inferSelect;
