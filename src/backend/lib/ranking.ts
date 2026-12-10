/**
 * Pure, deterministic, real-signal algorithmic Store ranking (`sort=recommended`).
 *
 * Scores visible listings exclusively from verifiable signals (zero fabricated
 * ratings or download counts):
 *  1. Decayed real engagement (0-60 pts): 30-day rolling window, 7-day half-life,
 *     weighted `install_starts * 3 + views * 1`, smoothed with `Math.log1p`.
 *  2. Freshness / recency boost (0-15 pts): smooth 14-day half-life decay from
 *     the listing's latest `updatedAt` / `createdAt` timestamp.
 *  3. Listing completeness & trust (0-20 pts): real icon (+8), rich bilingual
 *     JA+EN descriptions (+6), and editorial/server badges (`featured` +6,
 *     `official`/`verified` +3), capped at 20 pts.
 *  4. Category diversity re-ranking: greedy MMR-style soft penalty (`0.82^k`
 *     for the k-th prior listing in the same category), breaking ties stably by
 *     `baseScore DESC`, `updatedAt DESC`, `id ASC`.
 */

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const UTC_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/u;

export const ENGAGEMENT_WINDOW_DAYS = 30;
export const ENGAGEMENT_HALF_LIFE_DAYS = 7;
export const INSTALL_START_WEIGHT = 3;
export const VIEW_WEIGHT = 1;
export const ENGAGEMENT_MAX_POINTS = 60;
/** Raw decayed weighted signal value that saturates the 60-point cap. */
export const ENGAGEMENT_SATURATION_RAW = 1000;

export const FRESHNESS_MAX_POINTS = 15;
export const FRESHNESS_HALF_LIFE_DAYS = 14;

export const QUALITY_MAX_POINTS = 20;
export const ICON_POINTS = 8;
export const RICH_DESCRIPTION_MIN_CHARS = 20;
export const BILINGUAL_RICH_DESCRIPTION_POINTS = 6;
export const BILINGUAL_SHORT_DESCRIPTION_POINTS = 3;
export const SINGLE_LOCALE_DESCRIPTION_POINTS = 1;
export const FEATURED_BADGE_POINTS = 6;
export const TRUST_BADGE_POINTS = 3;

export const CATEGORY_DIVERSITY_DECAY = 0.82;

export interface DailyListingSignal {
  readonly listingId: string;
  readonly dayUtc: string;
  readonly views: number;
  readonly installStarts: number;
}

export interface RankableListing {
  readonly id: string;
  readonly category: string;
  readonly iconUrl: string | null;
  readonly descriptionJa: string;
  readonly descriptionEn: string;
  readonly badges: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ListingScoreBreakdown {
  readonly engagement: number;
  readonly freshness: number;
  readonly quality: number;
  readonly baseScore: number;
  readonly diversityMultiplier: number;
  readonly finalScore: number;
}

export interface RankedListing<T extends RankableListing> {
  readonly item: T;
  readonly breakdown: ListingScoreBreakdown;
}

function parseUtcDayMs(dayUtc: string): number | null {
  const match = UTC_DAY_RE.exec(dayUtc.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const ms = Date.UTC(year, month - 1, day);
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return ms;
}

function roundScore(value: number): number {
  return Math.round(value * 1_000_000_000) / 1_000_000_000;
}

/** Component 1 (0-60 pts): 30-day decayed real engagement, log1p-smoothed. */
export function computeEngagementScore(
  signals: readonly DailyListingSignal[],
  now: Date,
): number {
  if (signals.length === 0) return 0;
  const todayUtcMs = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  );
  let weightedSum = 0;
  for (const row of signals) {
    const dayMs = parseUtcDayMs(row.dayUtc);
    if (dayMs === null) continue;
    const rawAgeDays = (todayUtcMs - dayMs) / MS_PER_DAY;
    if (rawAgeDays > ENGAGEMENT_WINDOW_DAYS) continue;
    const ageDays = Math.max(0, rawAgeDays);
    const views = Number.isFinite(row.views) ? Math.max(0, row.views) : 0;
    const installStarts = Number.isFinite(row.installStarts)
      ? Math.max(0, row.installStarts)
      : 0;
    const dailyWeight =
      installStarts * INSTALL_START_WEIGHT + views * VIEW_WEIGHT;
    if (dailyWeight <= 0) continue;
    weightedSum +=
      dailyWeight * Math.pow(0.5, ageDays / ENGAGEMENT_HALF_LIFE_DAYS);
  }
  if (weightedSum <= 0) return 0;
  const scaled =
    ENGAGEMENT_MAX_POINTS *
    (Math.log1p(weightedSum) / Math.log1p(ENGAGEMENT_SATURATION_RAW));
  return roundScore(Math.min(ENGAGEMENT_MAX_POINTS, scaled));
}

/** Component 2 (0-15 pts): smooth 14-day exponential decay from recency. */
export function computeFreshnessScore(
  createdAt: string,
  updatedAt: string,
  now: Date,
): number {
  const updatedMs = Date.parse(updatedAt);
  const createdMs = Date.parse(createdAt);
  let latestMs: number;
  if (Number.isFinite(updatedMs) && Number.isFinite(createdMs)) {
    latestMs = Math.max(updatedMs, createdMs);
  } else if (Number.isFinite(updatedMs)) {
    latestMs = updatedMs;
  } else if (Number.isFinite(createdMs)) {
    latestMs = createdMs;
  } else {
    return 0;
  }
  const ageDays = Math.max(0, (now.getTime() - latestMs) / MS_PER_DAY);
  return roundScore(
    FRESHNESS_MAX_POINTS * Math.pow(0.5, ageDays / FRESHNESS_HALF_LIFE_DAYS),
  );
}

/** Component 3 (0-20 pts): verified listing completeness & real editorial badges. */
export function computeQualityScore(listing: RankableListing): number {
  const hasIcon = Boolean(listing.iconUrl && listing.iconUrl.trim().length > 0);
  const iconPoints = hasIcon ? ICON_POINTS : 0;

  const jaLen = listing.descriptionJa.trim().length;
  const enLen = listing.descriptionEn.trim().length;
  let descriptionPoints = 0;
  if (
    jaLen >= RICH_DESCRIPTION_MIN_CHARS &&
    enLen >= RICH_DESCRIPTION_MIN_CHARS
  ) {
    descriptionPoints = BILINGUAL_RICH_DESCRIPTION_POINTS;
  } else if (jaLen > 0 && enLen > 0) {
    descriptionPoints = BILINGUAL_SHORT_DESCRIPTION_POINTS;
  } else if (jaLen > 0 || enLen > 0) {
    descriptionPoints = SINGLE_LOCALE_DESCRIPTION_POINTS;
  }

  const normalizedBadges = new Set(
    listing.badges.map((badge) => badge.trim().toLowerCase()).filter(Boolean),
  );
  let badgePoints = 0;
  if (normalizedBadges.has("featured")) badgePoints += FEATURED_BADGE_POINTS;
  if (normalizedBadges.has("official") || normalizedBadges.has("verified")) {
    badgePoints += TRUST_BADGE_POINTS;
  }

  return Math.min(
    QUALITY_MAX_POINTS,
    iconPoints + descriptionPoints + badgePoints,
  );
}

/** Compute the pre-diversity base score breakdown for a single listing. */
export function scoreListing(
  listing: RankableListing,
  signals: readonly DailyListingSignal[],
  now: Date,
): Omit<ListingScoreBreakdown, "diversityMultiplier" | "finalScore"> {
  const engagement = computeEngagementScore(signals, now);
  const freshness = computeFreshnessScore(
    listing.createdAt,
    listing.updatedAt,
    now,
  );
  const quality = computeQualityScore(listing);
  return {
    engagement,
    freshness,
    quality,
    baseScore: roundScore(engagement + freshness + quality),
  };
}

function normalizeCategory(category: string): string {
  const trimmed = category.trim().toLowerCase();
  return trimmed || "general";
}

interface ScoredCandidate<T extends RankableListing> {
  readonly item: T;
  readonly category: string;
  readonly engagement: number;
  readonly freshness: number;
  readonly quality: number;
  readonly baseScore: number;
}

/** Deterministic comparator: baseScore DESC, updatedAt DESC, id ASC. */
function compareByBase<T extends RankableListing>(
  a: ScoredCandidate<T>,
  b: ScoredCandidate<T>,
): number {
  if (a.baseScore !== b.baseScore) return b.baseScore - a.baseScore;
  if (a.item.updatedAt !== b.item.updatedAt) {
    return a.item.updatedAt < b.item.updatedAt ? 1 : -1;
  }
  return a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0;
}

/**
 * Deterministically score and diversity-rerank listings using real signals.
 *
 * Grouping candidates by category (sorted by base score + tie-breaker) makes
 * the greedy MMR-style selection mathematically identical to scanning all
 * remaining items at every position while running in O(N log N + N * C) time.
 */
export function rankListings<T extends RankableListing>(
  items: readonly T[],
  signals: readonly DailyListingSignal[],
  now: Date,
): readonly RankedListing<T>[] {
  if (items.length === 0) return [];

  const signalsByListing = new Map<string, DailyListingSignal[]>();
  for (const row of signals) {
    let list = signalsByListing.get(row.listingId);
    if (!list) {
      list = [];
      signalsByListing.set(row.listingId, list);
    }
    list.push(row);
  }

  const buckets = new Map<string, ScoredCandidate<T>[]>();
  for (const item of items) {
    const base = scoreListing(item, signalsByListing.get(item.id) ?? [], now);
    const category = normalizeCategory(item.category);
    let bucket = buckets.get(category);
    if (!bucket) {
      bucket = [];
      buckets.set(category, bucket);
    }
    bucket.push({
      item,
      category,
      ...base,
    });
  }

  interface CategoryQueue {
    readonly items: ScoredCandidate<T>[];
    head: number;
    picked: number;
  }

  const queues: CategoryQueue[] = [];
  for (const bucket of buckets.values()) {
    bucket.sort(compareByBase);
    queues.push({ items: bucket, head: 0, picked: 0 });
  }

  const ranked: RankedListing<T>[] = [];
  for (let slot = 0; slot < items.length; slot += 1) {
    let bestQueue: CategoryQueue | null = null;
    let bestEffective = -1;
    let bestMultiplier = 1;
    let bestCandidate: ScoredCandidate<T> | null = null;

    for (const queue of queues) {
      if (queue.head >= queue.items.length) continue;
      const candidate = queue.items[queue.head]!;
      const multiplier = roundScore(
        Math.pow(CATEGORY_DIVERSITY_DECAY, queue.picked),
      );
      const effective = roundScore(candidate.baseScore * multiplier);

      if (bestCandidate === null) {
        bestQueue = queue;
        bestEffective = effective;
        bestMultiplier = multiplier;
        bestCandidate = candidate;
        continue;
      }

      const wins =
        effective !== bestEffective
          ? effective > bestEffective
          : compareByBase(candidate, bestCandidate) < 0;
      if (wins) {
        bestQueue = queue;
        bestEffective = effective;
        bestMultiplier = multiplier;
        bestCandidate = candidate;
      }
    }

    if (!bestQueue || !bestCandidate) break;
    bestQueue.head += 1;
    bestQueue.picked += 1;
    ranked.push({
      item: bestCandidate.item,
      breakdown: {
        engagement: bestCandidate.engagement,
        freshness: bestCandidate.freshness,
        quality: bestCandidate.quality,
        baseScore: bestCandidate.baseScore,
        diversityMultiplier: bestMultiplier,
        finalScore: bestEffective,
      },
    });
  }

  return ranked;
}
