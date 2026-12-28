import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { R2Bucket } from "@cloudflare/workers-types";
import {
  repositoryRelativeIconPath,
  rehostListingIcon,
  safeListingIconReference,
  validateListingIconBytes,
} from "../src/backend/lib/icon-rehost.ts";

const encoder = new TextEncoder();
const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const commit = "a".repeat(40);

function result(
  status: number,
  contentType: string,
  body: string | Uint8Array,
) {
  return {
    status,
    contentType,
    bytes: typeof body === "string" ? encoder.encode(body) : body,
  };
}

function recordingBucket() {
  const puts: Array<{
    key: string;
    value: Uint8Array;
    options: Record<string, unknown>;
  }> = [];
  const bucket = {
    async put(
      key: string,
      value: Uint8Array,
      options: Record<string, unknown>,
    ) {
      puts.push({ key, value, options });
      return {};
    },
  } as unknown as R2Bucket;
  return { bucket, puts };
}

describe("listing icon re-hosting", () => {
  test("discovers a relative repo icon at one pinned commit and re-hosts it", async () => {
    const { bucket, puts } = recordingBucket();
    const calls: string[] = [];
    const url = await rehostListingIcon({
      bucket,
      origin: "https://store.example.test/some/path",
      source: { git: "https://github.com/acme/widget.git" },
      discoverWhenMissing: true,
      fetcher: async (requestUrl) => {
        calls.push(requestUrl);
        if (requestUrl.endsWith("/commits/HEAD")) {
          return result(
            200,
            "application/json",
            JSON.stringify({ sha: commit }),
          );
        }
        if (requestUrl.endsWith(`/${commit}/.well-known/tcs.json`)) {
          return result(
            200,
            "text/plain; charset=utf-8",
            JSON.stringify({
              schemaVersion: "tcs.repo/v1",
              iconUrl: "assets/icon.png",
            }),
          );
        }
        if (requestUrl.endsWith(`/${commit}/assets/icon.png`)) {
          return result(200, "image/png", png);
        }
        throw new Error(`unexpected request ${requestUrl}`);
      },
    });

    expect(calls).toEqual([
      "https://api.github.com/repos/acme/widget/commits/HEAD",
      `https://raw.githubusercontent.com/acme/widget/${commit}/.well-known/tcs.json`,
      `https://raw.githubusercontent.com/acme/widget/${commit}/assets/icon.png`,
    ]);
    expect(url).toMatch(
      /^https:\/\/store\.example\.test\/icons\/[a-f0-9]{64}$/u,
    );
    expect(puts).toHaveLength(1);
    expect(puts[0]!.key).toMatch(/^icons\/[a-f0-9]{64}$/u);
    expect(puts[0]!.value).toEqual(png);
    expect(puts[0]!.options).toEqual({
      httpMetadata: {
        contentType: "image/png",
        cacheControl: "public, max-age=31536000, immutable",
      },
      customMetadata: {
        sha256: puts[0]!.key.slice("icons/".length),
        sourceCommit: commit,
      },
    });
  });

  test("uses a pinned 40-char source.ref directly without querying mutable /commits/HEAD", async () => {
    const { bucket, puts } = recordingBucket();
    const calls: string[] = [];
    const url = await rehostListingIcon({
      bucket,
      origin: "https://store.example.test",
      source: { git: "https://github.com/acme/widget.git", ref: commit },
      discoverWhenMissing: true,
      fetcher: async (requestUrl) => {
        calls.push(requestUrl);
        if (requestUrl.endsWith(`/${commit}/.well-known/tcs.json`)) {
          return result(
            200,
            "application/json",
            JSON.stringify({
              schemaVersion: "tcs.repo/v1",
              iconUrl: "assets/icon.png",
            }),
          );
        }
        if (requestUrl.endsWith(`/${commit}/assets/icon.png`)) {
          return result(200, "image/png", png);
        }
        throw new Error(`unexpected request ${requestUrl}`);
      },
    });
    expect(calls).toEqual([
      `https://raw.githubusercontent.com/acme/widget/${commit}/.well-known/tcs.json`,
      `https://raw.githubusercontent.com/acme/widget/${commit}/assets/icon.png`,
    ]);
    expect(url).toMatch(
      /^https:\/\/store\.example\.test\/icons\/[a-f0-9]{64}$/u,
    );
    expect(puts).toHaveLength(1);
    expect(puts[0]!.options.customMetadata).toEqual({
      sha256: puts[0]!.key.slice("icons/".length),
      sourceCommit: commit,
    });
  });

  test("resolves relative icons from a nested GitLab subgroup at the pinned commit", async () => {
    const { bucket, puts } = recordingBucket();
    const calls: string[] = [];
    const url = await rehostListingIcon({
      bucket,
      origin: "https://store.example.test",
      source: {
        git: "https://gitlab.com/acme/team/widgets.git",
        ref: commit,
      },
      discoverWhenMissing: true,
      fetcher: async (requestUrl) => {
        calls.push(requestUrl);
        if (
          requestUrl ===
          `https://gitlab.com/acme/team/widgets/-/raw/${commit}/.well-known/tcs.json`
        ) {
          return result(
            200,
            "application/json",
            JSON.stringify({
              schemaVersion: "tcs.repo/v1",
              iconUrl: "assets/icon.png",
            }),
          );
        }
        if (
          requestUrl ===
          `https://gitlab.com/acme/team/widgets/-/raw/${commit}/assets/icon.png`
        ) {
          return result(200, "image/png", png);
        }
        throw new Error(`unexpected request ${requestUrl}`);
      },
    });

    expect(calls).toEqual([
      `https://gitlab.com/acme/team/widgets/-/raw/${commit}/.well-known/tcs.json`,
      `https://gitlab.com/acme/team/widgets/-/raw/${commit}/assets/icon.png`,
    ]);
    expect(url).toMatch(/^https:\/\/store\.example\.test\/icons\//u);
    expect(puts).toHaveLength(1);
    expect(puts[0]!.options.customMetadata).toEqual({
      sha256: puts[0]!.key.slice("icons/".length),
      sourceCommit: commit,
    });
  });

  test("resolves relative Codeberg icons and rejects a non-commit source.ref without fallback", async () => {
    const { bucket, puts } = recordingBucket();
    const calls: string[] = [];
    const url = await rehostListingIcon({
      bucket,
      origin: "https://store.example.test",
      source: { git: "https://codeberg.org/acme/widget.git", ref: commit },
      discoverWhenMissing: true,
      fetcher: async (requestUrl) => {
        calls.push(requestUrl);
        if (
          requestUrl ===
          `https://codeberg.org/acme/widget/raw/commit/${commit}/.well-known/tcs.json`
        ) {
          return result(
            200,
            "application/json",
            JSON.stringify({
              schemaVersion: "tcs.repo/v1",
              iconUrl: "assets/icon.png",
            }),
          );
        }
        if (
          requestUrl ===
          `https://codeberg.org/acme/widget/raw/commit/${commit}/assets/icon.png`
        ) {
          return result(200, "image/png", png);
        }
        throw new Error(`unexpected request ${requestUrl}`);
      },
    });
    expect(url).toMatch(/^https:\/\/store\.example\.test\/icons\//u);
    expect(calls).toEqual([
      `https://codeberg.org/acme/widget/raw/commit/${commit}/.well-known/tcs.json`,
      `https://codeberg.org/acme/widget/raw/commit/${commit}/assets/icon.png`,
    ]);

    calls.length = 0;
    expect(
      await rehostListingIcon({
        bucket,
        origin: "https://store.example.test",
        source: { git: "https://github.com/acme/widget.git", ref: "main" },
        discoverWhenMissing: true,
        fetcher: async (requestUrl) => {
          calls.push(requestUrl);
          return result(200, "application/json", "{}");
        },
      }),
    ).toBeUndefined();
    expect(calls).toEqual([]);
    expect(puts).toHaveLength(1);
  });

  test("re-hosts an explicit absolute URL without resolving a repository", async () => {
    const { bucket, puts } = recordingBucket();
    const calls: string[] = [];
    const url = await rehostListingIcon({
      bucket,
      origin: "https://store.example.test",
      source: { git: "https://example.com/acme/widget.git" },
      reference: "https://cdn.example.com/icon.png",
      fetcher: async (requestUrl) => {
        calls.push(requestUrl);
        return result(200, "image/png", png);
      },
    });
    expect(url).toMatch(/^https:\/\/store\.example\.test\/icons\//u);
    expect(calls).toEqual(["https://cdn.example.com/icon.png"]);
    expect(puts).toHaveLength(1);
    expect(puts[0]!.options).toEqual({
      httpMetadata: {
        contentType: "image/png",
        cacheControl: "public, max-age=31536000, immutable",
      },
      customMetadata: { sha256: puts[0]!.key.slice("icons/".length) },
    });
  });

  test("unsafe references and unavailable managed storage degrade to no icon", async () => {
    const { bucket, puts } = recordingBucket();
    let fetchCount = 0;
    const fetcher = async () => {
      fetchCount += 1;
      return result(200, "image/png", png);
    };
    for (const reference of [
      "../secret.png",
      "%2e%2e/secret.png",
      "/root.png",
      "javascript:alert(1)",
      "https://cdn.example.com/icon.png?access_token=secret",
      "https://user:password@cdn.example.com/icon.png",
    ]) {
      expect(
        await rehostListingIcon({
          bucket,
          origin: "https://store.example.test",
          source: { git: "https://example.com/acme/widget.git" },
          reference,
          fetcher,
        }),
      ).toBeUndefined();
    }
    expect(
      await rehostListingIcon({
        bucket: undefined,
        origin: "https://store.example.test",
        source: { git: "https://github.com/acme/widget.git" },
        reference: "assets/icon.png",
        fetcher,
      }),
    ).toBeUndefined();
    expect(fetchCount).toBe(0);
    expect(puts).toHaveLength(0);
  });

  test("rejects oversized, mislabeled, and active SVG bodies", async () => {
    const { bucket, puts } = recordingBucket();
    for (const response of [
      result(200, "image/png", encoder.encode("not a png")),
      result(200, "text/html", png),
      result(200, "image/png", new Uint8Array(512 * 1024 + 1)),
      result(
        200,
        "image/svg+xml",
        '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
      ),
    ]) {
      expect(
        await rehostListingIcon({
          bucket,
          origin: "https://store.example.test",
          source: { git: "https://example.com/acme/widget.git" },
          reference: "https://cdn.example.com/icon",
          fetcher: async () => response,
        }),
      ).toBeUndefined();
    }
    expect(puts).toHaveLength(0);
  });
});

describe("listing icon validation", () => {
  test("accepts safe repository paths and credential-free HTTPS URLs", () => {
    expect(repositoryRelativeIconPath("assets/icon.png")).toBe(
      "assets/icon.png",
    );
    expect(safeListingIconReference("assets/icon.svg")).toBe("assets/icon.svg");
    expect(
      safeListingIconReference("https://cdn.example.com/icon.webp?v=1"),
    ).toBe("https://cdn.example.com/icon.webp?v=1");
  });

  test("validates declared media type against bytes", () => {
    expect(validateListingIconBytes("image/png", png)).toBe("image/png");
    expect(
      validateListingIconBytes(
        "image/svg+xml; charset=utf-8",
        encoder.encode(
          '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>',
        ),
      ),
    ).toBe("image/svg+xml");
    expect(validateListingIconBytes("image/jpeg", png)).toBeUndefined();
  });

  test("rejects namespace-prefixed, rebound-namespace, PI, link, external-url, and malformed SVG payloads while accepting static SVG icons", () => {
    const maliciousSvgs = [
      // Namespace-prefixed active SVG / XHTML elements
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:s="http://www.w3.org/2000/svg"><s:script>alert(1)</s:script></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:s="http://www.w3.org/2000/svg"><s:foreignObject><div xmlns="http://www.w3.org/1999/xhtml">phish</div></s:foreignObject></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:x="http://www.w3.org/1999/xlink"><a x:href="https://evil.example"><rect width="64" height="64"/></a></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:h="http://www.w3.org/1999/xhtml"><h:meta http-equiv="refresh" content="0;url=https://evil.example"/></svg>',
      '<s:svg xmlns:s="http://www.w3.org/2000/svg"><s:path d="M0 0"/></s:svg>',
      // Default-namespace XHTML rebinding on child or wrong/missing root namespace
      '<svg xmlns="http://www.w3.org/2000/svg"><meta xmlns="http://www.w3.org/1999/xhtml" http-equiv="refresh" content="0;url=https://evil.example"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><g xmlns="http://www.w3.org/1999/xhtml"/></svg>',
      '<svg xmlns="http://www.w3.org/1999/xhtml"><rect width="10" height="10"/></svg>',
      '<svg viewBox="0 0 64 64"><rect width="64" height="64"/></svg>',
      // Processing instructions, DOCTYPE, ENTITY, CDATA
      '<?xml version="1.0"?><?xml-stylesheet type="text/xsl" href="https://evil.example/x.xsl"?><svg xmlns="http://www.w3.org/2000/svg"/>',
      '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd"><svg xmlns="http://www.w3.org/2000/svg"/>',
      '<svg xmlns="http://www.w3.org/2000/svg"><![CDATA[<script>alert(1)</script>]]></svg>',
      // Hyperlinks, SMIL animation, style, event handlers, external url() and entity-encoded url()
      '<svg xmlns="http://www.w3.org/2000/svg"><a href="https://evil.example"><rect width="64" height="64"/></a></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><set attributeName="fill" to="red"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><animate attributeName="x" from="0" to="10"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><rect width="64" height="64" onload="alert(1)"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><rect width="64" height="64" style="fill:url(https://evil.example/t)"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><rect width="64" height="64" fill="url(https://evil.example/p.svg#g)"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><rect width="64" height="64" fill="&#117;rl(https://evil.example/p.svg#g)"/></svg>',
      // Malformed / trailing / unbalanced XML
      '<svg xmlns="http://www.w3.org/2000/svg"><rect width="64" height="64"/></svg><script>alert(1)</script>',
      '<svg xmlns="http://www.w3.org/2000/svg"><g><rect width="64" height="64"/></svg>',
    ];

    for (const payload of maliciousSvgs) {
      expect(
        validateListingIconBytes("image/svg+xml", encoder.encode(payload)),
      ).toBeUndefined();
    }

    // Positive controls: XML declaration, comments, gradients with local url(#id), title/desc, and checked-in icons.
    const validSvg = `<?xml version="1.0" encoding="UTF-8"?>
<!-- Static icon -->
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" role="img" aria-label="Sample">
  <title>Sample &amp; Icon</title>
  <desc>Clean geometric vector</desc>
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="64" y2="64" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#0ea5e9" />
      <stop offset="1" stop-color="#2563eb" />
    </linearGradient>
  </defs>
  <rect width="64" height="64" rx="14" fill="url(#bg)" />
  <circle cx="32" cy="32" r="14" fill="#ffffff" opacity="0.9" />
</svg>`;
    expect(
      validateListingIconBytes("image/svg+xml", encoder.encode(validSvg)),
    ).toBe("image/svg+xml");

    const repoRoot = resolve(import.meta.dir, "..");
    for (const iconPath of [
      "examples/edge-starter/icon.svg",
      "web/public/brand/computer.svg",
      "web/public/brand/office.svg",
      "web/public/brand/takos.svg",
      "web/public/brand/yurucommu.svg",
    ]) {
      const bytes = new Uint8Array(readFileSync(resolve(repoRoot, iconPath)));
      expect(validateListingIconBytes("image/svg+xml", bytes)).toBe(
        "image/svg+xml",
      );
    }
  });
});
