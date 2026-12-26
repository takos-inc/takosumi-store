import { guardedFetch } from "./fetch-guard.ts";
import {
  isImmutableRepositoryCommit,
  parsePublicGitRepository,
  publicRepositoryFileUrl,
  resolvePublicRepositoryCommit,
  type PublicRepositoryFetcher,
} from "./public-repository.ts";
import { canonicalTcsModulePath } from "../../../spec/listing-source.ts";
import type { ListingSource } from "../../../spec/listing.ts";
import type { ListingSourceV2 } from "../../../spec/v2/listing-source.ts";

/**
 * Best-effort README fetch for a listing's source repo, so the store detail
 * page can show real project docs (registry-grade listing pages). Only public
 * git-forge raw hosts are supported; the URL is derived entirely from the
 * listing's own source repository (never caller input) and fetched through the
 * SSRF-guarded fetcher. Returns null on any miss so the UI simply hides it.
 */

const README_NAMES = ["README.md", "readme.md", "Readme.md", "README"] as const;

export interface ListingReadme {
  readonly markdown: string;
  readonly sourceUrl: string;
}

export async function fetchListingReadme(
  source: ListingSource,
  options: {
    readonly verifiedRef?: string;
    readonly fetcher?: PublicRepositoryFetcher;
  } = {},
): Promise<ListingReadme | null> {
  const repository = parsePublicGitRepository(source.git);
  const modulePath = canonicalTcsModulePath(source.path);
  if (!repository || !modulePath) return null;
  if (
    options.verifiedRef !== undefined &&
    !isImmutableRepositoryCommit(options.verifiedRef)
  ) {
    return null;
  }
  const fetcher = options.fetcher ?? guardedFetch;
  const commit =
    options.verifiedRef ??
    (await resolvePublicRepositoryCommit(repository, fetcher));
  if (!commit) return null;

  // Prefer the module subdirectory's README, then the repo root.
  const moduleSegments = modulePath === "." ? [] : modulePath.split("/");
  const dirs = moduleSegments.length > 0 ? [moduleSegments, []] : [[]];

  for (const dir of dirs) {
    for (const filename of README_NAMES) {
      const url = publicRepositoryFileUrl(repository, commit, [
        ...dir,
        filename,
      ]);
      if (!url) return null;
      try {
        const result = await fetcher(url, {
          timeoutMs: 8_000,
          maxBytes: 256 * 1024,
          headers: { accept: "text/plain, text/markdown, */*" },
        });
        const text = new TextDecoder("utf-8", { fatal: true }).decode(
          result.bytes,
        );
        if (result.status === 200 && text.trim()) {
          return { markdown: text.slice(0, 256 * 1024), sourceUrl: url };
        }
      } catch {
        /* try the next candidate */
      }
    }
  }
  return null;
}

/** v2 README lookup prefers the reviewed module's README, then the repo root. */
export function fetchListingReadmeV2(
  source: ListingSourceV2,
  options: {
    readonly verifiedRef?: string;
    readonly fetcher?: PublicRepositoryFetcher;
  } = {},
): Promise<ListingReadme | null> {
  return fetchListingReadme(
    { git: source.git, path: source.path ?? "." },
    options,
  );
}
