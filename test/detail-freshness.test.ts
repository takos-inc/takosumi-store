import { afterEach, describe, expect, test } from "bun:test";
import type { ListingV2 } from "../spec/v2/listing.ts";
import type { AggregatedListing } from "../web/src/lib/aggregate.ts";
import {
  reconcileCatalogItems,
  resolveDetailView,
} from "../web/src/lib/detail-freshness.ts";
import { fetchListingByScopeSlug } from "../web/src/lib/tcs-client.ts";

function makeListing(overrides: Partial<ListingV2> = {}): ListingV2 {
  return {
    id: "tako/yurucommu",
    scope: "tako",
    slug: "yurucommu",
    source: {
      git: "https://github.com/takos-inc/yurucommu",
      path: "deploy/takoform-edge-v1",
    },
    category: "social",
    tags: ["social"],
    suggestedName: "yurucommu",
    name: { ja: "yurucommu", en: "yurucommu" },
    description: { ja: "説明", en: "Description" },
    badge: { ja: "追加候補", en: "Installable" },
    createdAt: "2026-12-08T00:00:00Z",
    updatedAt: "2026-12-08T00:00:00Z",
    ...overrides,
  };
}

describe("AppDetailPage live freshness and stale-cache eviction", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test("never renders a stale cached listing while live detail verification is pending", () => {
    const view = resolveDetailView({
      requestedId: "tako/yurucommu",
      loading: true,
      error: undefined,
      live: null,
    });
    expect(view).toEqual({
      listing: null,
      resolving: true,
      fetchFailed: false,
      notFound: false,
    });
  });

  test("returns notFound when live detail API reports 404 (hidden or in_development) and evicts it from catalog cache", () => {
    const view = resolveDetailView({
      requestedId: "tako/yurucommu",
      loading: false,
      error: undefined,
      live: { id: "tako/yurucommu", listing: null },
    });
    expect(view).toEqual({
      listing: null,
      resolving: false,
      fetchFailed: false,
      notFound: true,
    });

    const cachedFeed: AggregatedListing[] = [
      {
        ...makeListing(),
        seenOn: ["https://store.takosumi.com"],
        primaryServer: "https://store.takosumi.com",
        primaryHome: true,
      },
      {
        ...makeListing({ id: "tako/edge-starter", slug: "edge-starter" }),
        seenOn: ["https://store.takosumi.com"],
        primaryServer: "https://store.takosumi.com",
        primaryHome: true,
      },
    ];
    const pruned = reconcileCatalogItems(cachedFeed, "tako/yurucommu", null);
    expect(pruned.map((item) => item.id)).toEqual(["tako/edge-starter"]);
  });

  test("replaces stale cached metadata with the fresh live detail (including in_development badges)", () => {
    const updated = makeListing({
      badges: ["in_development"],
      badge: { ja: "開発中", en: "In development" },
    });
    const view = resolveDetailView({
      requestedId: "tako/yurucommu",
      loading: false,
      error: undefined,
      live: { id: "tako/yurucommu", listing: updated },
    });
    expect(view.listing?.badges).toEqual(["in_development"]);
    expect(view.notFound).toBe(false);

    const cachedFeed: AggregatedListing[] = [
      {
        ...makeListing(),
        seenOn: ["https://store.takosumi.com"],
        primaryServer: "https://store.takosumi.com",
        primaryHome: true,
      },
    ];
    const synced = reconcileCatalogItems(cachedFeed, "tako/yurucommu", updated);
    expect(synced[0]?.badges).toEqual(["in_development"]);
    expect(synced[0]?.seenOn).toEqual(["https://store.takosumi.com"]);
  });

  test("ignores a previous route's live payload when navigating to another listing", () => {
    const prev = makeListing({ id: "tako/edge-starter", slug: "edge-starter" });
    const view = resolveDetailView({
      requestedId: "tako/yurucommu",
      loading: true,
      error: undefined,
      live: { id: "tako/edge-starter", listing: prev },
    });
    expect(view).toEqual({
      listing: null,
      resolving: true,
      fetchFailed: false,
      notFound: false,
    });
  });

  test("surfaces fetchFailed instead of retaining a stale CTA if live verification fails", () => {
    const prev = makeListing();
    const view = resolveDetailView({
      requestedId: "tako/yurucommu",
      loading: false,
      error: new Error("listing 503"),
      live: { id: "tako/yurucommu", listing: prev },
    });
    expect(view).toEqual({
      listing: null,
      resolving: false,
      fetchFailed: true,
      notFound: false,
    });
  });

  test("fetchListingByScopeSlug bypasses browser HTTP cache with cache: no-store", async () => {
    const calls: { url: string; cache?: RequestCache }[] = [];
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      calls.push({ url: String(input), cache: init?.cache });
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const result = await fetchListingByScopeSlug(
      "https://store.takosumi.com",
      "tako",
      "yurucommu",
    );
    expect(result).toBeNull();
    expect(calls).toEqual([
      {
        url: "https://store.takosumi.com/tcs/v2/listings/tako/yurucommu",
        cache: "no-store",
      },
    ]);
  });
});
