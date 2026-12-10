import { describe, expect, test } from "bun:test";
import {
  CATEGORY_DIVERSITY_DECAY,
  computeEngagementScore,
  computeFreshnessScore,
  computeQualityScore,
  ENGAGEMENT_MAX_POINTS,
  FRESHNESS_MAX_POINTS,
  QUALITY_MAX_POINTS,
  rankListings,
  type DailyListingSignal,
  type RankableListing,
} from "../src/backend/lib/ranking.ts";

const NOW = new Date("2026-12-10T12:00:00.000Z");

function makeListing(
  overrides: Partial<RankableListing> & { id: string },
): RankableListing {
  return {
    category: "tools",
    iconUrl: "https://store.test/icons/abc.png",
    descriptionJa: "日本語の詳しい説明文で、20文字以上の内容を含みます。",
    descriptionEn:
      "Detailed English description that clearly exceeds twenty characters.",
    badges: [],
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("algorithmic ranking module (src/backend/lib/ranking.ts)", () => {
  test("engagement score weights install_starts (3x) higher than views (1x)", () => {
    const viewOnly = computeEngagementScore(
      [{ listingId: "a", dayUtc: "2026-12-10", views: 10, installStarts: 0 }],
      NOW,
    );
    const installOnly = computeEngagementScore(
      [{ listingId: "a", dayUtc: "2026-12-10", views: 0, installStarts: 10 }],
      NOW,
    );
    const equalWeightViews = computeEngagementScore(
      [{ listingId: "a", dayUtc: "2026-12-10", views: 30, installStarts: 0 }],
      NOW,
    );
    expect(installOnly).toBeGreaterThan(viewOnly);
    expect(installOnly).toBe(equalWeightViews);
  });

  test("engagement score applies a 7-day half-life decay, ignores signals older than 30 days, and saturates cleanly at 60", () => {
    const today = computeEngagementScore(
      [{ listingId: "a", dayUtc: "2026-12-10", views: 20, installStarts: 0 }],
      NOW,
    );
    const sevenDaysAgo = computeEngagementScore(
      [{ listingId: "a", dayUtc: "2026-12-03", views: 20, installStarts: 0 }],
      NOW,
    );
    const halfCountToday = computeEngagementScore(
      [{ listingId: "a", dayUtc: "2026-12-10", views: 10, installStarts: 0 }],
      NOW,
    );
    // 20 views 7 days ago has exact same decayed weight (10) as 10 views today.
    expect(sevenDaysAgo).toBe(halfCountToday);
    expect(today).toBeGreaterThan(sevenDaysAgo);

    // Signals older than 30 days (2026-11-09 is 31 days before 2026-12-10) contribute 0.
    const expired = computeEngagementScore(
      [
        {
          listingId: "a",
          dayUtc: "2026-11-09",
          views: 500,
          installStarts: 200,
        },
      ],
      NOW,
    );
    expect(expired).toBe(0);

    // Viral outlier saturates cleanly at 60 points (log1p smoothed).
    const viral = computeEngagementScore(
      [
        {
          listingId: "a",
          dayUtc: "2026-12-10",
          views: 100_000,
          installStarts: 50_000,
        },
      ],
      NOW,
    );
    expect(viral).toBe(ENGAGEMENT_MAX_POINTS);
  });

  test("freshness boost decays smoothly with a 14-day half-life from the latest timestamp", () => {
    const brandNew = computeFreshnessScore(
      "2026-12-10T12:00:00.000Z",
      "2026-12-10T12:00:00.000Z",
      NOW,
    );
    const fourteenDaysOld = computeFreshnessScore(
      "2026-11-26T12:00:00.000Z",
      "2026-11-26T12:00:00.000Z",
      NOW,
    );
    const oldUpdatedRecently = computeFreshnessScore(
      "2025-01-01T00:00:00.000Z",
      "2026-12-10T12:00:00.000Z",
      NOW,
    );
    const ancient = computeFreshnessScore(
      "2024-01-01T00:00:00.000Z",
      "2024-01-01T00:00:00.000Z",
      NOW,
    );

    expect(brandNew).toBe(FRESHNESS_MAX_POINTS);
    expect(fourteenDaysOld).toBeCloseTo(FRESHNESS_MAX_POINTS / 2, 6);
    expect(oldUpdatedRecently).toBe(FRESHNESS_MAX_POINTS);
    expect(ancient).toBeLessThan(0.01);
  });

  test("quality & trust score rewards real icon, rich bilingual descriptions, and editorial badges within 0-20 pts", () => {
    const bare = makeListing({
      id: "bare",
      iconUrl: null,
      descriptionJa: "",
      descriptionEn: "",
      badges: [],
    });
    const iconOnly = makeListing({
      id: "icon",
      descriptionJa: "",
      descriptionEn: "",
      badges: [],
    });
    const bilingual = makeListing({
      id: "bilingual",
      badges: [],
    });
    const verified = makeListing({
      id: "verified",
      badges: ["verified"],
    });
    const official = makeListing({
      id: "official",
      badges: ["official"],
    });
    const featured = makeListing({
      id: "featured",
      badges: ["featured"],
    });
    const featuredAndOfficial = makeListing({
      id: "both",
      badges: ["featured", "official", "verified"],
    });

    expect(computeQualityScore(bare)).toBe(0);
    expect(computeQualityScore(iconOnly)).toBe(8);
    expect(computeQualityScore(bilingual)).toBe(14);
    expect(computeQualityScore(verified)).toBe(17);
    expect(computeQualityScore(official)).toBe(17);
    expect(computeQualityScore(featured)).toBe(20);
    expect(computeQualityScore(featuredAndOfficial)).toBe(QUALITY_MAX_POINTS);
  });

  test("cold-start ranking surfaces fresh, complete, trusted listings over stale bare stubs with zero signals", () => {
    const items = [
      makeListing({
        id: "a/stale-stub",
        category: "tools",
        iconUrl: null,
        descriptionJa: "",
        descriptionEn: "",
        createdAt: "2025-01-01T00:00:00.000Z",
        updatedAt: "2025-01-01T00:00:00.000Z",
      }),
      makeListing({
        id: "b/fresh-featured",
        category: "productivity",
        badges: ["featured"],
        createdAt: "2026-12-10T00:00:00.000Z",
        updatedAt: "2026-12-10T00:00:00.000Z",
      }),
      makeListing({
        id: "c/fresh-complete",
        category: "developer",
        badges: [],
        createdAt: "2026-12-09T00:00:00.000Z",
        updatedAt: "2026-12-09T00:00:00.000Z",
      }),
    ];

    const ranked = rankListings(items, [], NOW);
    expect(ranked.map((r) => r.item.id)).toEqual([
      "b/fresh-featured",
      "c/fresh-complete",
      "a/stale-stub",
    ]);
    for (const r of ranked) {
      expect(r.breakdown.engagement).toBe(0);
    }
  });

  test("MMR-style category diversity spreads top slots across categories instead of clustering one category", () => {
    // 5 identical-age productivity apps with slightly descending signals, plus 3 other categories with comparable signals.
    const items = [
      makeListing({ id: "prod/1", category: "productivity" }),
      makeListing({ id: "prod/2", category: "productivity" }),
      makeListing({ id: "prod/3", category: "productivity" }),
      makeListing({ id: "prod/4", category: "productivity" }),
      makeListing({ id: "prod/5", category: "productivity" }),
      makeListing({ id: "dev/1", category: "developer" }),
      makeListing({ id: "social/1", category: "social" }),
      makeListing({ id: "tools/1", category: "tools" }),
    ];
    const signals: DailyListingSignal[] = [
      {
        listingId: "prod/1",
        dayUtc: "2026-12-10",
        views: 20,
        installStarts: 5,
      },
      {
        listingId: "prod/2",
        dayUtc: "2026-12-10",
        views: 18,
        installStarts: 5,
      },
      {
        listingId: "prod/3",
        dayUtc: "2026-12-10",
        views: 16,
        installStarts: 5,
      },
      {
        listingId: "prod/4",
        dayUtc: "2026-12-10",
        views: 14,
        installStarts: 5,
      },
      {
        listingId: "prod/5",
        dayUtc: "2026-12-10",
        views: 12,
        installStarts: 5,
      },
      { listingId: "dev/1", dayUtc: "2026-12-10", views: 10, installStarts: 4 },
      {
        listingId: "social/1",
        dayUtc: "2026-12-10",
        views: 9,
        installStarts: 4,
      },
      {
        listingId: "tools/1",
        dayUtc: "2026-12-10",
        views: 8,
        installStarts: 4,
      },
    ];

    const ranked = rankListings(items, signals, NOW);
    // Top 4 should span all 4 distinct categories rather than prod/1..prod/4.
    const top4Categories = new Set(
      ranked.slice(0, 4).map((r) => r.item.category),
    );
    expect(top4Categories.size).toBe(4);
    expect(ranked[0]!.item.id).toBe("prod/1");
    expect(ranked[0]!.breakdown.diversityMultiplier).toBe(1);

    // Second productivity item carries the exact 0.82^1 multiplier.
    const secondProd = ranked.find((r) => r.item.id === "prod/2")!;
    expect(secondProd.breakdown.diversityMultiplier).toBe(
      CATEGORY_DIVERSITY_DECAY,
    );
  });

  test("breaks equal-score ties deterministically by updatedAt DESC, then id ASC", () => {
    const items = [
      makeListing({
        id: "scope/zeta",
        category: "tools",
        updatedAt: "2026-10-01T00:00:00.000Z",
        createdAt: "2026-10-01T00:00:00.000Z",
      }),
      makeListing({
        id: "scope/alpha",
        category: "social",
        updatedAt: "2026-10-01T00:00:00.000Z",
        createdAt: "2026-10-01T00:00:00.000Z",
      }),
      makeListing({
        id: "scope/beta",
        category: "developer",
        updatedAt: "2026-10-01T00:00:00.000Z",
        createdAt: "2026-10-01T00:00:00.000Z",
      }),
    ];

    // All three have identical scores across distinct categories -> id ASC.
    const firstRun = rankListings(items, [], NOW).map((r) => r.item.id);
    const reversedRun = rankListings([...items].reverse(), [], NOW).map(
      (r) => r.item.id,
    );
    expect(firstRun).toEqual(["scope/alpha", "scope/beta", "scope/zeta"]);
    expect(reversedRun).toEqual(firstRun);

    // When timestamps differ slightly (even if freshness is identical via same age or zeroed):
    const tiedOld = [
      makeListing({
        id: "scope/older-a",
        category: "tools",
        iconUrl: null,
        descriptionJa: "",
        descriptionEn: "",
        createdAt: "2020-01-01T00:00:00.000Z",
        updatedAt: "2020-01-01T00:00:00.000Z",
      }),
      makeListing({
        id: "scope/newer-z",
        category: "social",
        iconUrl: null,
        descriptionJa: "",
        descriptionEn: "",
        createdAt: "2020-01-02T00:00:00.000Z",
        updatedAt: "2020-01-02T00:00:00.000Z",
      }),
    ];
    expect(rankListings(tiedOld, [], NOW).map((r) => r.item.id)).toEqual([
      "scope/newer-z",
      "scope/older-a",
    ]);
  });
});
