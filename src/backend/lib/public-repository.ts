import { guardedFetch, type GuardedResult } from "./fetch-guard.ts";
import { canonicalTcsGitUrl } from "../../../spec/listing-source.ts";

const COMMIT_SHA = /^[a-f0-9]{40}$/u;

export type PublicForgeHost = "github.com" | "gitlab.com" | "codeberg.org";

export interface PublicGitRepository {
  readonly host: PublicForgeHost;
  readonly segments: readonly string[];
  readonly projectPath: string;
}

export type PublicRepositoryFetcher = (
  url: string,
  options?: Parameters<typeof guardedFetch>[1],
) => Promise<GuardedResult>;

/** Parse only canonical repository URLs on the supported public forges. */
export function parsePublicGitRepository(
  rawGitUrl: string,
): PublicGitRepository | undefined {
  const canonical = canonicalTcsGitUrl(rawGitUrl);
  if (!canonical) return undefined;
  let url: URL;
  try {
    url = new URL(canonical);
  } catch {
    return undefined;
  }
  const host = url.hostname.toLowerCase();
  if (
    url.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (host !== "github.com" && host !== "gitlab.com" && host !== "codeberg.org")
  ) {
    return undefined;
  }
  const segments = url.pathname.split("/").filter(Boolean);
  if (
    segments.some(
      (segment) =>
        !segment ||
        segment === "." ||
        segment === ".." ||
        segment.includes("/") ||
        segment.includes("\\") ||
        /[\u0000-\u001f\u007f]/u.test(segment),
    ) ||
    segments.length < 2 ||
    (host !== "gitlab.com" && segments.length !== 2)
  ) {
    return undefined;
  }
  return {
    host,
    segments,
    projectPath: segments.join("/"),
  };
}

export function isImmutableRepositoryCommit(ref: string): boolean {
  return COMMIT_SHA.test(ref);
}

/** Build a raw file URL from a trusted repository, immutable commit, and path. */
export function publicRepositoryFileUrl(
  repository: PublicGitRepository,
  commit: string,
  relativePath: readonly string[],
): string | undefined {
  if (
    !isImmutableRepositoryCommit(commit) ||
    relativePath.length === 0 ||
    relativePath.some(
      (segment) =>
        !segment ||
        segment === "." ||
        segment === ".." ||
        segment.includes("/") ||
        segment.includes("\\") ||
        /[\u0000-\u001f\u007f]/u.test(segment),
    )
  ) {
    return undefined;
  }
  const repoPath = repository.segments.map(encodeURIComponent).join("/");
  const filePath = relativePath.map(encodeURIComponent).join("/");
  switch (repository.host) {
    case "github.com":
      return `https://raw.githubusercontent.com/${repoPath}/${commit}/${filePath}`;
    case "gitlab.com":
      return `https://gitlab.com/${repoPath}/-/raw/${commit}/${filePath}`;
    case "codeberg.org":
      return `https://codeberg.org/${repoPath}/raw/commit/${commit}/${filePath}`;
  }
}

async function readJson(
  fetcher: PublicRepositoryFetcher,
  url: URL,
  headers: Record<string, string>,
): Promise<unknown | undefined> {
  const result = await fetcher(url.toString(), {
    timeoutMs: 5_000,
    maxBytes: 64 * 1024,
    headers,
  });
  if (result.status !== 200) return undefined;
  try {
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(result.bytes),
    ) as unknown;
  } catch {
    return undefined;
  }
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function latestCommitFrom(value: unknown): string | undefined {
  const records = Array.isArray(value) ? value : [value];
  for (const item of records) {
    const record = objectRecord(item);
    const sha = record?.sha ?? record?.id;
    if (typeof sha === "string" && COMMIT_SHA.test(sha)) return sha;
  }
  return undefined;
}

/** Resolve the forge's default branch to a commit SHA without auth or redirects. */
export async function resolvePublicRepositoryCommit(
  repository: PublicGitRepository,
  fetcher: PublicRepositoryFetcher = guardedFetch,
): Promise<string | undefined> {
  const segments = repository.segments.map(encodeURIComponent);
  if (repository.host === "github.com") {
    const value = await readJson(
      fetcher,
      new URL(
        `https://api.github.com/repos/${segments.join("/")}/commits/HEAD`,
      ),
      {
        accept: "application/vnd.github+json",
        "user-agent": "takosumi-store-public-repository-reader",
      },
    );
    return latestCommitFrom(value);
  }

  let defaultBranch: unknown;
  if (repository.host === "gitlab.com") {
    const project = await readJson(
      fetcher,
      new URL(
        `https://gitlab.com/api/v4/projects/${encodeURIComponent(repository.projectPath)}`,
      ),
      { accept: "application/json" },
    );
    defaultBranch = objectRecord(project)?.default_branch;
  } else {
    const [owner, repo] = segments;
    const project = await readJson(
      fetcher,
      new URL(`https://codeberg.org/api/v1/repos/${owner}/${repo}`),
      { accept: "application/json" },
    );
    defaultBranch = objectRecord(project)?.default_branch;
  }
  if (
    typeof defaultBranch !== "string" ||
    !defaultBranch.trim() ||
    defaultBranch.length > 255 ||
    /[\u0000-\u001f\u007f]/u.test(defaultBranch)
  ) {
    return undefined;
  }

  const commitsUrl =
    repository.host === "gitlab.com"
      ? new URL(
          `https://gitlab.com/api/v4/projects/${encodeURIComponent(repository.projectPath)}/repository/commits`,
        )
      : new URL(
          `https://codeberg.org/api/v1/repos/${segments[0]}/${segments[1]}/commits`,
        );
  commitsUrl.searchParams.set(
    repository.host === "gitlab.com" ? "ref_name" : "sha",
    defaultBranch,
  );
  commitsUrl.searchParams.set(
    repository.host === "gitlab.com" ? "per_page" : "limit",
    "1",
  );
  const commits = await readJson(fetcher, commitsUrl, {
    accept: "application/json",
  });
  return latestCommitFrom(commits);
}
