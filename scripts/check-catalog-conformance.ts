#!/usr/bin/env bun
/**
 * Pre-publish conformance & reachability CLI gate for all visible
 * `takosumi-store` catalog listings (45 visible and 1 in-development entry).
 *
 * Usage:
 *   bun run check:catalog-conformance
 *   bun run check:catalog-conformance -- --store-url https://store.takosumi.com
 *   bun run check:catalog-conformance -- --listing tako/yurucommu --json
 *   bun run check:catalog-conformance -- --concurrency 6 --edge-version 1.0.1
 *   bun run check:catalog-conformance -- --concurrency 6 --edge-version 2.0.0
 */
import { OFFICIAL_SOURCES } from "./load-official-listings.ts";
import {
  checkCatalogConformance,
  DEFAULT_LISTING_CONCURRENCY,
  DEFAULT_REQUIRED_EDGE_PROVIDER_VERSION,
  fetchVisibleListingsFromStore,
  SUPPORTED_EDGE_FORMS_BY_VERSION,
  validatePublicHttpsStoreUrl,
  type CatalogListingTarget,
} from "./catalog-conformance.ts";

const SEMVER_VERSION_PATTERN =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;
const MAX_LISTING_CONCURRENCY = 16;

export interface CheckCatalogCliOptions {
  readonly storeUrl: string | null;
  readonly listingFilter: string | null;
  readonly json: boolean;
  readonly includeInDevelopment: boolean;
  readonly requireImmutableRef: boolean;
  readonly concurrency: number;
  readonly edgeVersion: string;
}

export function parseArgs(argv: readonly string[]): CheckCatalogCliOptions {
  let storeUrl: string | null = null;
  let listingFilter: string | null = null;
  let json = false;
  let includeInDevelopment = false;
  let requireImmutableRef = false;
  let concurrency = DEFAULT_LISTING_CONCURRENCY;
  let edgeVersion = DEFAULT_REQUIRED_EDGE_PROVIDER_VERSION;

  const requireFlagValue = (flag: string, raw: string | undefined): string => {
    if (raw === undefined) {
      throw new Error(`${flag} requires a value`);
    }
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.startsWith("-")) {
      throw new Error(`${flag} requires a value`);
    }
    if (trimmed !== raw) {
      throw new Error(
        `${flag} value must not have leading or trailing whitespace`,
      );
    }
    return raw;
  };

  const parseStoreUrl = (raw: string | undefined): string => {
    const value = requireFlagValue("--store-url", raw);
    const urlError = validatePublicHttpsStoreUrl(value);
    if (urlError) {
      throw new Error(`--store-url is invalid: ${urlError}`);
    }
    return value;
  };

  const parseListing = (raw: string | undefined): string =>
    requireFlagValue("--listing", raw);

  const parseConcurrency = (raw: string | undefined): number => {
    if (!raw || !/^[1-9]\d*$/u.test(raw)) {
      throw new Error(
        `--concurrency requires an integer between 1 and ${MAX_LISTING_CONCURRENCY}`,
      );
    }
    const value = Number(raw);
    if (
      !Number.isSafeInteger(value) ||
      value < 1 ||
      value > MAX_LISTING_CONCURRENCY
    ) {
      throw new Error(
        `--concurrency requires an integer between 1 and ${MAX_LISTING_CONCURRENCY}`,
      );
    }
    return value;
  };

  const parseEdgeVersion = (raw: string | undefined): string => {
    if (!raw || !SEMVER_VERSION_PATTERN.test(raw)) {
      throw new Error(
        `--edge-version requires a SemVer string like "${DEFAULT_REQUIRED_EDGE_PROVIDER_VERSION}"`,
      );
    }
    if (!Object.hasOwn(SUPPORTED_EDGE_FORMS_BY_VERSION, raw)) {
      const supported = Object.keys(SUPPORTED_EDGE_FORMS_BY_VERSION).join(", ");
      throw new Error(
        `--edge-version "${raw}" is not in the supported Form allowlist (supported: ${supported})`,
      );
    }
    return raw;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--json") {
      json = true;
    } else if (arg === "--include-in-development") {
      includeInDevelopment = true;
    } else if (arg === "--require-immutable-ref") {
      requireImmutableRef = true;
    } else if (arg === "--store-url") {
      storeUrl = parseStoreUrl(argv[++i]);
    } else if (arg.startsWith("--store-url=")) {
      storeUrl = parseStoreUrl(arg.slice("--store-url=".length));
    } else if (arg === "--listing") {
      listingFilter = parseListing(argv[++i]);
    } else if (arg.startsWith("--listing=")) {
      listingFilter = parseListing(arg.slice("--listing=".length));
    } else if (arg === "--concurrency") {
      concurrency = parseConcurrency(argv[++i]);
    } else if (arg.startsWith("--concurrency=")) {
      concurrency = parseConcurrency(arg.slice("--concurrency=".length));
    } else if (arg === "--edge-version") {
      edgeVersion = parseEdgeVersion(argv[++i]);
    } else if (arg.startsWith("--edge-version=")) {
      edgeVersion = parseEdgeVersion(arg.slice("--edge-version=".length));
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return {
    storeUrl,
    listingFilter,
    json,
    includeInDevelopment,
    requireImmutableRef,
    concurrency,
    edgeVersion,
  };
}

if (import.meta.main) {
  const {
    storeUrl,
    listingFilter,
    json,
    includeInDevelopment,
    requireImmutableRef,
    concurrency,
    edgeVersion,
  } = parseArgs(process.argv.slice(2));
  const rawTargets: CatalogListingTarget[] = storeUrl
    ? await fetchVisibleListingsFromStore(storeUrl)
    : OFFICIAL_SOURCES.map((source) => ({
        id: `${source.scope}/${source.slug}`,
        git: source.git,
        path: source.path,
        ref: source.ref,
        releaseTag: source.releaseTag,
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

  const allowedForms = SUPPORTED_EDGE_FORMS_BY_VERSION[edgeVersion];
  if (!allowedForms) {
    throw new Error(
      `--edge-version "${edgeVersion}" is not in the supported Form allowlist`,
    );
  }

  const summary = await checkCatalogConformance(targets, {
    listingConcurrency: concurrency,
    expectedEdgeProviderVersion: edgeVersion,
    allowedForms,
    checkWorkerAssetsGuard: true,
    checkStaticHtmlRoutes: true,
    includeInDevelopment,
    requireImmutableRef: storeUrl ? requireImmutableRef : true,
  });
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
        `[${status}] ${report.id} (${report.modulePath} @ ${report.resolvedRef ?? "<unresolved>"} ${report.resolvedCommit?.slice(0, 12) ?? ""}) — edge=${report.edgeProviderVersion ?? "none"}, static=${report.isStaticOnly}, forms=${report.declaredForms.length}, tf=${report.tfFileCount}, lockfile=${report.hasLockfile}, rotatable=${report.rotatableResources.length}, manifests=${report.manifests.length}, files=${fileTotal}\n`,
      );
      for (const v of report.violations) {
        process.stderr.write(`  - [${v.code}] ${v.message}\n`);
      }
    }
    const passedCount = summary.listings.filter((r) => r.ok).length;
    const failedCount = summary.checkedCount - passedCount;
    process.stdout.write(
      `Catalog conformance: ${summary.ok ? "PASSED" : "FAILED"} (${passedCount}/${summary.checkedCount} passed, ${failedCount} failed, ${summary.skippedCount} skipped)\n`,
    );
  }

  if (!summary.ok) {
    process.exit(1);
  }
}
