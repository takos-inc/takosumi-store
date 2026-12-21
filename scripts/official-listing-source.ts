import { listingToInsert } from "../src/backend/db/listings-store.ts";
import { canonicalModulePath } from "../src/backend/lib/listing-validate.ts";
import type { Listing } from "../spec/listing.ts";
import type { ListingInsert } from "../src/backend/db/schema.ts";
import type { ListingSource } from "../spec/listing-source.ts";

const PRESENTATION_KEYS = [
  "category",
  "tags",
  "suggestedName",
  "name",
  "description",
  // The official badge describes the reviewed target or development status.
] as const;

const MODULE_KEYS = ["kind", "surface", "provider"] as const;

/**
 * Official listing manifests own their Git coordinate. Repository metadata
 * fetched from a mutable remote HEAD may enrich presentation only; it cannot
 * redirect the module selected by the reviewed manifest.
 */
export function officialListingSource(
  manifest: ListingSource,
  _repositoryMetadata: Readonly<Record<string, unknown>>,
): ListingSource {
  return { git: manifest.git, path: manifest.path };
}

export type OfficialAvailability = "visible" | "in_development";

export type OfficialListing = Listing & {
  readonly availability?: OfficialAvailability;
};

/** Preserve the reviewed module path, including an explicit root dot, and
 * curated availability status in the Store row written by both official
 * synchronization entrypoints. */
export function officialListingToInsert(
  listing: OfficialListing,
): ListingInsert {
  const row = listingToInsert(listing);
  const path = canonicalModulePath(listing.source.path ?? "");
  if (path === undefined) {
    throw new Error("official listing source path is not canonical");
  }
  const status = listing.availability ?? "visible";
  return { ...row, path, status };
}

/**
 * Repository metadata describes one module selected by `modulePath`. Generic
 * presentation may enrich every listing from that repository, but deployment
 * semantics only apply when the official listing selects that exact module.
 *
 * This prevents a repository's root/self-host provider (for example
 * Cloudflare) from overwriting an alternate managed module (for example
 * `deploy/takoform`) in the Store.
 */
export function officialListingMetadataOverrides(
  manifest: ListingSource,
  repositoryMetadata: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const key of PRESENTATION_KEYS) {
    if (repositoryMetadata[key] !== undefined) {
      out[key] = repositoryMetadata[key];
    }
  }
  if (repositoryMetadata.modulePath === manifest.path) {
    for (const key of MODULE_KEYS) {
      if (repositoryMetadata[key] !== undefined) {
        out[key] = repositoryMetadata[key];
      }
    }
  }
  return out;
}
