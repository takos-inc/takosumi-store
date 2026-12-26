import { describe, expect, test } from "bun:test";
import { guardedFetch } from "../src/backend/lib/fetch-guard.ts";
import { fetchListingReadme } from "../src/backend/lib/readme.ts";

const commit = "a".repeat(40);

function jsonResult(value: unknown) {
  return {
    status: 200,
    contentType: "application/json",
    bytes: new TextEncoder().encode(JSON.stringify(value)),
  };
}

describe("listing README lookup", () => {
  test("resolves a nested GitLab subgroup to one verified commit", async () => {
    const calls: Array<{ url: string; headers?: Record<string, string> }> = [];
    const result = await fetchListingReadme(
      {
        git: "https://gitlab.com/acme/team/widgets.git",
        path: "deploy/takoform-edge-v2",
      },
      {
        fetcher: async (url, options) => {
          calls.push({ url, headers: options?.headers });
          if (url.endsWith("/api/v4/projects/acme%2Fteam%2Fwidgets")) {
            return jsonResult({ default_branch: "release/2026" });
          }
          if (url.includes("/repository/commits?")) {
            expect(new URL(url).searchParams.get("ref_name")).toBe(
              "release/2026",
            );
            return jsonResult([{ id: commit }]);
          }
          if (
            url ===
            `https://gitlab.com/acme/team/widgets/-/raw/${commit}/deploy/takoform-edge-v2/README.md`
          ) {
            return {
              status: 200,
              contentType: "text/markdown",
              bytes: new TextEncoder().encode("# Project\n"),
            };
          }
          throw new Error(`unexpected request ${url}`);
        },
      },
    );

    expect(result).toEqual({
      markdown: "# Project\n",
      sourceUrl: `https://gitlab.com/acme/team/widgets/-/raw/${commit}/deploy/takoform-edge-v2/README.md`,
    });
    expect(calls.map((call) => call.url)).toEqual([
      "https://gitlab.com/api/v4/projects/acme%2Fteam%2Fwidgets",
      expect.stringContaining("/repository/commits?"),
      `https://gitlab.com/acme/team/widgets/-/raw/${commit}/deploy/takoform-edge-v2/README.md`,
    ]);
    for (const call of calls) {
      expect(call.headers).not.toHaveProperty("authorization");
    }
  });

  test("uses a supplied immutable ref and never falls back for a mutable ref", async () => {
    const urls: string[] = [];
    const fetcher = async (url: string) => {
      urls.push(url);
      return {
        status: 200,
        contentType: "text/plain",
        bytes: new TextEncoder().encode("README content"),
      };
    };
    const pinned = await fetchListingReadme(
      { git: "https://codeberg.org/acme/widget.git", path: "." },
      { verifiedRef: commit, fetcher },
    );
    expect(pinned?.sourceUrl).toBe(
      `https://codeberg.org/acme/widget/raw/commit/${commit}/README.md`,
    );
    expect(pinned).not.toBeNull();
    expect(urls).toEqual([pinned!.sourceUrl]);

    urls.length = 0;
    expect(
      await fetchListingReadme(
        { git: "https://codeberg.org/acme/widget.git", path: "." },
        { verifiedRef: "main", fetcher },
      ),
    ).toBeNull();
    expect(urls).toEqual([]);
  });

  test("resolves a Codeberg default branch to a commit before reading", async () => {
    const calls: string[] = [];
    const result = await fetchListingReadme(
      { git: "https://codeberg.org/acme/widget.git", path: "." },
      {
        fetcher: async (url) => {
          calls.push(url);
          if (url === "https://codeberg.org/api/v1/repos/acme/widget") {
            return jsonResult({ default_branch: "docs/current" });
          }
          if (url.includes("/commits?")) {
            expect(new URL(url).searchParams.get("sha")).toBe("docs/current");
            return jsonResult([{ sha: commit }]);
          }
          if (
            url ===
            `https://codeberg.org/acme/widget/raw/commit/${commit}/README.md`
          ) {
            return {
              status: 200,
              contentType: "text/markdown",
              bytes: new TextEncoder().encode("# Codeberg\n"),
            };
          }
          throw new Error(`unexpected request ${url}`);
        },
      },
    );
    expect(result?.markdown).toBe("# Codeberg\n");
    expect(calls).toEqual([
      "https://codeberg.org/api/v1/repos/acme/widget",
      expect.stringContaining("/commits?"),
      `https://codeberg.org/acme/widget/raw/commit/${commit}/README.md`,
    ]);
  });

  test("rejects unsafe repository and module paths without making a request", async () => {
    let fetchCount = 0;
    const fetcher = async () => {
      fetchCount += 1;
      return {
        status: 200,
        contentType: "text/plain",
        bytes: new TextEncoder().encode("README content"),
      };
    };
    for (const source of [
      { git: "https://example.com/acme/widget.git", path: "." },
      { git: "https://user:secret@gitlab.com/acme/widget.git", path: "." },
      { git: "https://gitlab.com/acme/widget.git?ref=main", path: "." },
      { git: "https://gitlab.com/acme/team/widgets.git", path: "../private" },
    ]) {
      expect(await fetchListingReadme(source, { fetcher })).toBeNull();
    }
    expect(fetchCount).toBe(0);
  });

  test("returns no README when default-branch metadata cannot be verified", async () => {
    const calls: string[] = [];
    const result = await fetchListingReadme(
      { git: "https://codeberg.org/acme/widget.git", path: "." },
      {
        fetcher: async (url) => {
          calls.push(url);
          return {
            status: 429,
            contentType: "application/json",
            bytes: new Uint8Array(),
          };
        },
      },
    );
    expect(result).toBeNull();
    expect(calls).toEqual(["https://codeberg.org/api/v1/repos/acme/widget"]);
  });

  test("guarded forge requests omit ambient credentials and refuse redirects", async () => {
    let init: RequestInit | undefined;
    const result = await guardedFetch(
      "https://api.github.com/repos/acme/widget",
      {
        fetchImpl: (async (
          _input: RequestInfo | URL,
          requestInit?: RequestInit,
        ) => {
          init = requestInit;
          return new Response("{}", { status: 200 });
        }) as unknown as typeof fetch,
      },
    );
    expect(result.status).toBe(200);
    expect(init?.credentials).toBe("omit");
    expect(init?.redirect).toBe("manual");
  });
});
