import type { ListingV2 } from "../../../spec/v2/listing.ts";
import type { AggregatedListing } from "./aggregate.ts";

export interface LiveDetailResult {
  readonly id: string;
  readonly listing: ListingV2 | null;
}

export interface LiveDetailSnapshot {
  readonly requestedId: string;
  readonly loading: boolean;
  readonly error: unknown;
  /** Latest resolved response from GET /tcs/v2/listings/:scope/:slug (null on 404). */
  readonly live: LiveDetailResult | null;
}

export interface DetailViewState {
  readonly listing: ListingV2 | null;
  readonly resolving: boolean;
  readonly fetchFailed: boolean;
  readonly notFound: boolean;
}

/**
 * Resolve detail page state strictly from the live detail API response for the
 * active route (`requestedId`) rather than trusting the in-memory catalog list
 * cache. A listing that has been hidden or moved to `in_development` returns
 * 404 (`listing: null`) on the live detail API and immediately clears any
 * stale active install CTA.
 */
export function resolveDetailView(
  snapshot: LiveDetailSnapshot,
): DetailViewState {
  const matchesRoute = snapshot.live?.id === snapshot.requestedId;
  if (!snapshot.loading && snapshot.error) {
    return {
      listing: null,
      resolving: false,
      fetchFailed: true,
      notFound: false,
    };
  }
  if (snapshot.loading && !matchesRoute) {
    return {
      listing: null,
      resolving: true,
      fetchFailed: false,
      notFound: false,
    };
  }
  if (matchesRoute) {
    const listing = snapshot.live!.listing;
    return {
      listing,
      resolving: false,
      fetchFailed: false,
      notFound: listing === null,
    };
  }
  return {
    listing: null,
    resolving: false,
    fetchFailed: Boolean(snapshot.error),
    notFound: !snapshot.error,
  };
}

/**
 * Reconcile a live detail response back into the in-memory catalog feed so a
 * hidden or `in_development` listing (404 -> `null`) is evicted immediately
 * and updated metadata replaces stale cached entries.
 */
export function reconcileCatalogItems(
  items: readonly AggregatedListing[],
  id: string,
  liveListing: ListingV2 | null,
): readonly AggregatedListing[] {
  const idx = items.findIndex((item) => item.id === id);
  if (idx === -1) return items;
  if (liveListing === null) {
    return [...items.slice(0, idx), ...items.slice(idx + 1)];
  }
  const existing = items[idx]!;
  return [
    ...items.slice(0, idx),
    {
      ...liveListing,
      seenOn: existing.seenOn,
      primaryServer: existing.primaryServer,
      primaryHome: existing.primaryHome,
    },
    ...items.slice(idx + 1),
  ];
}
