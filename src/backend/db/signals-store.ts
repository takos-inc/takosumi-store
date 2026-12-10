import { gte, sql } from "drizzle-orm";
import type { StoreDb } from "./client.ts";
import { listingSignalDaily, type ListingSignalDailyRow } from "./schema.ts";
import type { DailyListingSignal } from "../lib/ranking.ts";

export const SIGNAL_EVENT_TYPES = ["view", "install_start"] as const;
export type SignalEventType = (typeof SIGNAL_EVENT_TYPES)[number];

export const MAX_SIGNAL_EVENTS_PER_VIEWER_HOUR = 60;
export const SIGNAL_DEDUP_RETENTION_DAYS = 2;
export const SIGNAL_DAILY_RETENTION_DAYS = 45;
export const SIGNAL_RATE_LIMIT_RETENTION_MS = 24 * 60 * 60 * 1000;
export const SIGNAL_WINDOW_DAYS = 30;
const OPPORTUNISTIC_DEDUP_PRUNE_LIMIT = 50;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** Format a Date as a UTC calendar date (`YYYY-MM-DD`). */
export function utcDayString(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** Shift a Date by whole UTC days and format as `YYYY-MM-DD`. */
export function utcDayOffset(date: Date, deltaDays: number): string {
  const baseUtcMidnight = Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate(),
  );
  return new Date(baseUtcMidnight + deltaDays * MS_PER_DAY)
    .toISOString()
    .slice(0, 10);
}

/** Reserve one signal event in an atomic UTC-hour fixed window per viewer hash. */
export async function reserveSignalRateLimit(
  db: StoreDb,
  viewerHash: string,
  now: Date,
  maxPerHour = MAX_SIGNAL_EVENTS_PER_VIEWER_HOUR,
): Promise<boolean> {
  const bucketStart = `${now.toISOString().slice(0, 13)}:00:00.000Z`;
  const retentionCutoff = new Date(
    now.getTime() - SIGNAL_RATE_LIMIT_RETENTION_MS,
  ).toISOString();
  await db.run(sql`
    DELETE FROM listing_signal_rate_limits
    WHERE viewer_hash = ${viewerHash}
      AND bucket_start < ${retentionCutoff}
  `);
  const rows = await db.all<{ count: number }>(sql`
    INSERT INTO listing_signal_rate_limits (viewer_hash, bucket_start, count)
    VALUES (${viewerHash}, ${bucketStart}, 1)
    ON CONFLICT (viewer_hash, bucket_start) DO UPDATE
      SET count = listing_signal_rate_limits.count + 1
      WHERE listing_signal_rate_limits.count < ${maxPerHour}
    RETURNING count
  `);
  return rows.length === 1;
}

/**
 * Record one deduplicated engagement signal (`view` or `install_start`) for a
 * visible listing on the current UTC day. Returns `{ recorded: false }` when
 * the salted `(listing, event, utc_day, viewer)` key was already seen today.
 */
export async function recordListingSignalEvent(
  db: StoreDb,
  input: {
    readonly listingId: string;
    readonly event: SignalEventType;
    readonly dedupKey: string;
    readonly now: Date;
  },
): Promise<{ readonly recorded: boolean }> {
  const dayUtc = utcDayString(input.now);
  const inserted = await db.all<{ dedup_key: string }>(sql`
    INSERT INTO listing_signal_dedup (dedup_key, day_utc)
    VALUES (${input.dedupKey}, ${dayUtc})
    ON CONFLICT (dedup_key) DO NOTHING
    RETURNING dedup_key
  `);
  if (inserted.length !== 1) {
    return { recorded: false };
  }

  const viewsDelta = input.event === "view" ? 1 : 0;
  const installsDelta = input.event === "install_start" ? 1 : 0;
  await db.run(sql`
    INSERT INTO listing_signal_daily (listing_id, day_utc, views, install_starts)
    VALUES (${input.listingId}, ${dayUtc}, ${viewsDelta}, ${installsDelta})
    ON CONFLICT (listing_id, day_utc) DO UPDATE
      SET views = listing_signal_daily.views + ${viewsDelta},
          install_starts = listing_signal_daily.install_starts + ${installsDelta}
  `);

  // Opportunistically keep dedup storage bounded even if cron isn't active.
  // Best-effort only: a transient cleanup failure must never fail an already
  // committed signal write.
  try {
    await pruneStaleSignalDedup(db, input.now, OPPORTUNISTIC_DEDUP_PRUNE_LIMIT);
  } catch {
    // Best-effort hot-path pruning; scheduled cron GC retries cleanly.
  }
  return { recorded: true };
}

/**
 * Fetch aggregated daily signals within the trailing rolling window using the
 * indexed `day_utc` range scan (1 bound parameter, never hits D1's inArray cap).
 */
export async function listRecentDailySignals(
  db: StoreDb,
  now: Date,
  windowDays = SIGNAL_WINDOW_DAYS,
): Promise<readonly DailyListingSignal[]> {
  const cutoffDay = utcDayOffset(now, -Math.max(0, Math.floor(windowDays)));
  const rows = (await db
    .select()
    .from(listingSignalDaily)
    .where(
      gte(listingSignalDaily.dayUtc, cutoffDay),
    )) as ListingSignalDailyRow[];
  return rows.map((row) => ({
    listingId: row.listingId,
    dayUtc: row.dayUtc,
    views: Number(row.views),
    installStarts: Number(row.installStarts),
  }));
}

/** Prune deduplication keys strictly older than 2 UTC days in D1-safe batches. */
export async function pruneStaleSignalDedup(
  db: StoreDb,
  now: Date,
  limit = 500,
): Promise<number> {
  const boundedLimit = Math.max(1, Math.min(500, Math.floor(limit)));
  const cutoffDay = utcDayOffset(now, -SIGNAL_DEDUP_RETENTION_DAYS);
  const deleted = await db.all<{ dedup_key: string }>(sql`
    DELETE FROM listing_signal_dedup
    WHERE rowid IN (
      SELECT rowid FROM listing_signal_dedup
      WHERE day_utc < ${cutoffDay}
      LIMIT ${boundedLimit}
    )
    RETURNING dedup_key
  `);
  return deleted.length;
}

/** Prune stale daily engagement rows older than 45 UTC days in D1-safe batches. */
export async function pruneStaleSignalDaily(
  db: StoreDb,
  now: Date,
  limit = 500,
): Promise<number> {
  const boundedLimit = Math.max(1, Math.min(500, Math.floor(limit)));
  const cutoffDay = utcDayOffset(now, -SIGNAL_DAILY_RETENTION_DAYS);
  const deleted = await db.all<{ listing_id: string }>(sql`
    DELETE FROM listing_signal_daily
    WHERE rowid IN (
      SELECT rowid FROM listing_signal_daily
      WHERE day_utc < ${cutoffDay}
      LIMIT ${boundedLimit}
    )
    RETURNING listing_id
  `);
  return deleted.length;
}

/** Prune stale signal rate-limit buckets (>24h old) in D1-safe batches. */
export async function pruneStaleSignalRateLimits(
  db: StoreDb,
  now: Date,
  limit = 500,
): Promise<number> {
  const boundedLimit = Math.max(1, Math.min(500, Math.floor(limit)));
  const cutoff = new Date(
    now.getTime() - SIGNAL_RATE_LIMIT_RETENTION_MS,
  ).toISOString();
  const deleted = await db.all<{ viewer_hash: string }>(sql`
    DELETE FROM listing_signal_rate_limits
    WHERE rowid IN (
      SELECT rowid FROM listing_signal_rate_limits
      WHERE bucket_start < ${cutoff}
      LIMIT ${boundedLimit}
    )
    RETURNING viewer_hash
  `);
  return deleted.length;
}
