#!/usr/bin/env bun
/**
 * Pre-publish conformance & reachability CLI gate for visible `takosumi-store`
 * catalog listings.
 *
 * Usage:
 *   bun run check:catalog-conformance
 *   bun run check:catalog-conformance -- --store-url https://store.takosumi.com
 *   bun run check:catalog-conformance -- --listing tako/yurucommu --json
 */
import type { ListingsPageV2 } from "../spec/v2/api.ts";
import { OFFICIAL_SOURCES } from "./load-official-listings.ts";
import {
  checkCatalogConformance,
  type CatalogListingTarget,
} from "./catalog-conformance.ts";

function parseArgs(argv: readonly string[]): {
  readonly storeUrl: string | null;
  readonly listingFilter: string | null;
  readonly json: boolean;
} {
  let storeUrl: string | null = null;
  let listingFilter: string | null = null;
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--json") {
      json = true;
    } else if (arg === "--store-url") {
      storeUrl = argv[++i] ?? null;
      if (!storeUrl) throw new Error("--store-url requires a value");
    } else if (arg.startsWith("--store-url=")) {
      storeUrl = arg.slice("--store-url=".length);
    } else if (arg === "--listing") {
      listingFilter = argv[++i] ?? null;
      if (!listingFilter) throw new Error("--listing requires a value");
    } else if (arg.startsWith("--listing=")) {
      listingFilter = arg.slice("--listing=".length);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return { storeUrl, listingFilter, json };
}

async function fetchVisibleListingsFromStore(
  storeUrl: string,
): Promise<CatalogListingTarget[]> {
  const base = storeUrl.trim().replace(/\/+$/u, "");
  const out: CatalogListingTarget[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    pages += 1;
    if (pages > 50) throw new Error("catalog pagination exceeded 50 pages");
    const params = new URLSearchParams({ limit: "100" });
    if (cursor) params.set("cursor", cursor);
    const res = await fetch(`${base}/tcs/v2/listings?${params}`, {
      headers: { accept: "application/json" },
    });
    if (!res.ok) {
      throw new Error(
        `GET ${base}/tcs/v2/listings returned HTTP ${res.status}`,
      );
    }
    const page = (await res.json()) as ListingsPageV2;
    for (const item of page.items) {
      if (item.badges?.includes("in_development")) continue;
      out.push({
        id: item.id,
        git: item.source.git,
        path: item.source.path ?? ".",
        availability: "visible",
      });
    }
    cursor = page.nextCursor;
  } while (cursor);
  return out;
}

if (import.meta.main) {
  const { storeUrl, listingFilter, json } = parseArgs(process.argv.slice(2));
  const rawTargets: CatalogListingTarget[] = storeUrl
    ? await fetchVisibleListingsFromStore(storeUrl)
    : OFFICIAL_SOURCES.map((source) => ({
        id: `${source.scope}/${source.slug}`,
        git: source.git,
        path: source.path,
        availability: source.availability,
      }));

  const targets = listingFilter
    ? rawTargets.filter((target) => target.id === listingFilter)
    : rawTargets;

  if (targets.length === 0) {
    throw new Error(
      listingFilter
        ? `no catalog listing matched --listing ${listingFilter}`
        : "no visible catalog listings found to check",
    );
  }

  const summary = await checkCatalogConformance(targets);
  if (json) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else {
    for (const report of summary.listings) {
      const status = report.ok ? "PASS" : "FAIL";
      const fileTotal = report.manifests.reduce(
        (sum, manifest) => sum + manifest.files.length,
        0,
      );
      process.stdout.write(
        `[${status}] ${report.id} (${report.modulePath} @ ${report.resolvedRef ?? "<unresolved>"} ${report.resolvedCommit?.slice(0, 12) ?? ""}) — ${report.tfFileCount} .tf files, lockfile=${report.hasLockfile}, rotatable=${report.rotatableResources.length}, manifests=${report.manifests.length}, files=${fileTotal}\n`,
      );
      for (const v of report.violations) {
        process.stderr.write(`  - [${v.code}] ${v.message}\n`);
      }
    }
    process.stdout.write(
      `Catalog conformance: ${summary.ok ? "PASSED" : "FAILED"} (${summary.checkedCount} visible checked, ${summary.skippedCount} non-visible skipped)\n`,
    );
  }

  if (!summary.ok) {
    process.exit(1);
  }
}
