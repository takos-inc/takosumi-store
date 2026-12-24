/**
 * Install handoff — build a public Takos `/install?...` deep-link from a
 * Listing. The Takos dashboard parses this query to PRE-FILL its add flow
 * (parseInstallPrefill in takosumi/dashboard/src/lib/install-link.ts); nothing
 * installs from the URL — the visitor confirms on their own Takos dashboard,
 * runs the compatibility check, and clicks install. There is no server call:
 * this is a plain cross-site link the user opens against their own Takos origin.
 *
 * The handoff carries the repository, the display name, and — when the listing
 * reviewed one non-root module — that module path. A listing that reviews the
 * repository root emits no `path`, which leaves the module choice to the
 * installer's own scan. The legacy v1 overload always carried a path; the
 * branch below covers both shapes. For a reviewed module, the catalog page
 * can also identify the public listing so the installer can offer to scan
 * the same repository for other configurations.
 */
import type { Listing } from "../../../spec/listing.ts";
import type { ListingV2 } from "../../../spec/v2/listing.ts";

const OFFICIAL_EDGE_STARTER_REPOS = new Set([
  "https://github.com/takos-inc/takosumi-store",
  "https://github.com/takos-inc/takosumi-store.git",
]);

// A reviewed path is a discovery hint only. The dashboard checks the
// selected source and the user's connections before installation.
export function installHintKey(source: ListingV2["source"]) {
  if (
    source.path === "deploy/takoform-edge-v2" ||
    source.path === "deploy/takoform-edge-v1" ||
    (source.path === "examples/edge-starter" &&
      OFFICIAL_EDGE_STARTER_REPOS.has(source.git.trim()))
  ) {
    return "edgeModuleHint";
  }
  return "compatibilityHint";
}

export function buildInstallUrl(
  takosOrigin: string,
  listing: Listing | ListingV2,
  catalogPage?: URL,
): string {
  const base = takosOrigin.trim().replace(/\/+$/, "");
  const parsedBase = new URL(base);
  if (parsedBase.protocol !== "https:" && parsedBase.protocol !== "http:") {
    throw new TypeError("takosOrigin must use https: or http:");
  }
  const url = new URL(`${parsedBase.origin}/install`);
  url.searchParams.set("git", listing.source.git);
  if ("path" in listing.source && listing.source.path) {
    url.searchParams.set("path", listing.source.path);
  }
  // name is capped at 96 chars by the parser.
  url.searchParams.set("name", listing.suggestedName.slice(0, 96));
  if (
    catalogPage &&
    (catalogPage.protocol === "https:" || catalogPage.protocol === "http:") &&
    listing.source.path &&
    listing.source.path !== "." &&
    listing.id === `${listing.scope}/${listing.slug}`
  ) {
    url.hash = new URLSearchParams({
      tcsBase: catalogPage.origin,
      tcsListing: listing.id,
    }).toString();
  }
  return url.toString();
}
