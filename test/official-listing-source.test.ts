import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { installHintKey } from "../web/src/lib/install-link.ts";
import { isImmutableGitRef } from "../scripts/catalog-conformance.ts";
import {
  OFFICIAL_SOURCES,
  rawGithubUrl,
} from "../scripts/load-official-listings.ts";
import {
  officialListingMetadataOverrides,
  officialListingSource,
  type OfficialListing,
} from "../scripts/official-listing-source.ts";

describe("official listing source authority", () => {
  test("the reviewed Edge apps describe connection requirements before handoff", () => {
    for (const slug of [
      "edge-starter",
      "yurucommu",
      "takos",
      "vyline",
      "takos-storage",
      "yurumeet",
      "excalidraw",
      "omni-tools",
      "mermaid-live-editor",
      "piskel",
      "minipaint",
      "sqlime",
      "json-crack",
      "keeweb",
    ]) {
      const app = OFFICIAL_SOURCES.find((item) => item.slug === slug)!;
      expect(app.display.badge.en).toBe("For Takoform Edge");
      expect(installHintKey({ git: app.git, path: app.path })).toBe(
        "edgeModuleHint",
      );
      expect(app.display.description.ja).not.toContain("無料枠");
      expect(app.display.description.en.toLowerCase()).not.toContain(
        "free tier",
      );
    }
    const git = "https://github.com/example/app";
    expect(installHintKey({ git })).toBe("compatibilityHint");
    expect(installHintKey({ git, path: "." })).toBe("compatibilityHint");
    expect(installHintKey({ git, path: "deploy/docker" })).toBe(
      "compatibilityHint",
    );
    expect(installHintKey({ git, path: "examples/edge-starter" })).toBe(
      "compatibilityHint",
    );
  });

  test("official listing SQL retains each reviewed root and nested module path, provider, category, and availability", () => {
    const manifestOnlyEnv = {
      ...process.env,
      TAKOSUMI_STORE_OFFICIAL_METADATA_MODE: "manifest-only",
      TAKOSUMI_STORE_ICON_REHOST: "",
      TAKOSUMI_STORE_OFFICIAL_LOCAL_REPO_ROOT: "",
    };
    const result = spawnSync(
      process.execPath,
      ["scripts/load-official-listings.ts"],
      {
        cwd: process.cwd(),
        encoding: "utf8",
        env: manifestOnlyEnv,
      },
    );
    expect(result.status).toBe(0);

    const expectedJsonResult = spawnSync(
      process.execPath,
      ["scripts/load-official-listings.ts", "--expected-json"],
      {
        cwd: process.cwd(),
        encoding: "utf8",
        env: manifestOnlyEnv,
      },
    );
    expect(expectedJsonResult.status).toBe(0);
    const emitted = JSON.parse(expectedJsonResult.stdout) as OfficialListing[];
    const emittedById = new Map(emitted.map((row) => [row.id, row] as const));

    const statementsById = new Map<string, string>();
    for (const block of result.stdout.split("\n\n")) {
      const match = block.match(/VALUES \('([^']+)'/);
      if (match) statementsById.set(match[1]!, block);
    }

    const expectedRows = [
      [
        "tako/edge-starter",
        "edge-starter",
        "https://github.com/takos-inc/takosumi-store",
        "examples/edge-starter",
        "edge",
        "starter",
        "visible",
      ],
      [
        "tako/yurucommu",
        "yurucommu",
        "https://github.com/takos-inc/yurucommu",
        "deploy/takoform-edge-v2",
        "edge",
        "social",
        "visible",
      ],
      [
        "tako/excalidraw",
        "excalidraw",
        "https://github.com/takos-inc/excalidraw",
        "deploy/takoform-edge-v2",
        "edge",
        "productivity",
        "visible",
      ],
      [
        "tako/omni-tools",
        "omni-tools",
        "https://github.com/takos-inc/omni-tools",
        "deploy/takoform-edge-v2",
        "edge",
        "tools",
        "visible",
      ],
      [
        "tako/homer",
        "homer",
        "https://github.com/takos-inc/homer",
        "deploy/takoform-edge-v2",
        "edge",
        "productivity",
        "visible",
      ],
      [
        "tako/mermaid-live-editor",
        "mermaid-live-editor",
        "https://github.com/takos-inc/mermaid-live-editor",
        "deploy/takoform-edge-v2",
        "edge",
        "developer",
        "visible",
      ],
      [
        "tako/piskel",
        "piskel",
        "https://github.com/takos-inc/piskel",
        "deploy/takoform-edge-v2",
        "edge",
        "productivity",
        "visible",
      ],
      [
        "tako/minipaint",
        "minipaint",
        "https://github.com/takos-inc/miniPaint",
        "deploy/takoform-edge-v2",
        "edge",
        "productivity",
        "visible",
      ],
      [
        "tako/sqlime",
        "sqlime",
        "https://github.com/takos-inc/sqlime",
        "deploy/takoform-edge-v2",
        "edge",
        "developer",
        "visible",
      ],
      [
        "tako/dashy",
        "dashy",
        "https://github.com/takos-inc/dashy",
        "deploy/takoform-edge-v2",
        "edge",
        "productivity",
        "visible",
      ],
      [
        "tako/json-crack",
        "json-crack",
        "https://github.com/takos-inc/jsoncrack.com",
        "deploy/takoform-edge-v2",
        "edge",
        "developer",
        "visible",
      ],
      [
        "tako/keeweb",
        "keeweb",
        "https://github.com/takos-inc/keeweb",
        "deploy/takoform-edge-v2",
        "edge",
        "tools",
        "visible",
      ],
      [
        "tako/yurumeet",
        "yurumeet",
        "https://github.com/takos-inc/yurumeet",
        "deploy/takoform-edge-v2",
        "edge",
        "social",
        "visible",
      ],
      [
        "tako/takos",
        "takos",
        "https://github.com/takos-inc/takos",
        "deploy/takoform-edge-v2",
        "edge",
        "workspace",
        "visible",
      ],
      [
        "tako/takos-office",
        "takos-office",
        "https://github.com/takos-inc/takos-office",
        "deploy/takoform-edge-v2",
        "edge",
        "productivity",
        "visible",
      ],
      [
        "tako/takos-storage",
        "takos-storage",
        "https://github.com/takos-inc/takos-storage",
        "deploy/takoform-edge-v2",
        "edge",
        "storage",
        "visible",
      ],
      [
        "tako/vyline",
        "vyline",
        "https://github.com/takos-inc/vyline",
        "deploy/takoform-edge-v2",
        "edge",
        "social",
        "visible",
      ],
      [
        "tako/cyberchef",
        "cyberchef",
        "https://github.com/takos-inc/cyberchef",
        "deploy/takoform-edge-v2",
        "edge",
        "developer",
        "visible",
      ],
      [
        "tako/swagger-editor",
        "swagger-editor",
        "https://github.com/takos-inc/swagger-editor",
        "deploy/takoform-edge-v2",
        "edge",
        "developer",
        "visible",
      ],
      [
        "tako/pdfjs",
        "pdfjs",
        "https://github.com/takos-inc/pdfjs",
        "deploy/takoform-edge-v2",
        "edge",
        "productivity",
        "visible",
      ],
      [
        "tako/regex-vis",
        "regex-vis",
        "https://github.com/takos-inc/regex-vis",
        "deploy/takoform-edge-v2",
        "edge",
        "developer",
        "visible",
      ],
      [
        "tako/netron",
        "netron",
        "https://github.com/takos-inc/netron",
        "deploy/takoform-edge-v2",
        "edge",
        "developer",
        "visible",
      ],
      [
        "tako/svgomg",
        "svgomg",
        "https://github.com/takos-inc/svgomg",
        "deploy/takoform-edge-v2",
        "edge",
        "design",
        "visible",
      ],
      [
        "tako/vega-editor",
        "vega-editor",
        "https://github.com/takos-inc/vega-editor",
        "deploy/takoform-edge-v2",
        "edge",
        "developer",
        "visible",
      ],
      [
        "tako/super-productivity",
        "super-productivity",
        "https://github.com/takos-inc/super-productivity",
        "deploy/takoform-edge-v2",
        "edge",
        "productivity",
        "visible",
      ],
      [
        "tako/tiddlywiki",
        "tiddlywiki",
        "https://github.com/takos-inc/tiddlywiki",
        "deploy/takoform-edge-v2",
        "edge",
        "productivity",
        "visible",
      ],
      [
        "tako/beepbox",
        "beepbox",
        "https://github.com/takos-inc/beepbox",
        "deploy/takoform-edge-v2",
        "edge",
        "media",
        "visible",
      ],
      [
        "tako/takos-notes",
        "takos-notes",
        "https://github.com/takos-inc/takos-notes",
        "deploy/takoform-edge-v2",
        "edge",
        "productivity",
        "visible",
      ],
      [
        "tako/takos-links",
        "takos-links",
        "https://github.com/takos-inc/takos-links",
        "deploy/takoform-edge-v2",
        "edge",
        "productivity",
        "visible",
      ],
      [
        "tako/takos-drop",
        "takos-drop",
        "https://github.com/takos-inc/takos-drop",
        "deploy/takoform-edge-v2",
        "edge",
        "security",
        "visible",
      ],
      [
        "tako/takos-tasks",
        "takos-tasks",
        "https://github.com/takos-inc/takos-tasks",
        "deploy/takoform-edge-v2",
        "edge",
        "productivity",
        "visible",
      ],
      [
        "tako/takos-forms",
        "takos-forms",
        "https://github.com/takos-inc/takos-forms",
        "deploy/takoform-edge-v2",
        "edge",
        "productivity",
        "visible",
      ],
      [
        "tako/takos-rss",
        "takos-rss",
        "https://github.com/takos-inc/takos-rss",
        "deploy/takoform-edge-v2",
        "edge",
        "productivity",
        "visible",
      ],
      [
        "tako/takos-analytics",
        "takos-analytics",
        "https://github.com/takos-inc/takos-analytics",
        "deploy/takoform-edge-v2",
        "edge",
        "developer",
        "visible",
      ],
      [
        "tako/scalar-api",
        "scalar-api",
        "https://github.com/takos-inc/scalar-api",
        "deploy/takoform-edge-v2",
        "edge",
        "developer",
        "visible",
      ],
      [
        "tako/graphiql",
        "graphiql",
        "https://github.com/takos-inc/graphiql",
        "deploy/takoform-edge-v2",
        "edge",
        "developer",
        "visible",
      ],
      [
        "tako/diff-studio",
        "diff-studio",
        "https://github.com/takos-inc/diff-studio",
        "deploy/takoform-edge-v2",
        "edge",
        "developer",
        "visible",
      ],
      [
        "tako/nomnoml",
        "nomnoml",
        "https://github.com/takos-inc/nomnoml",
        "deploy/takoform-edge-v2",
        "edge",
        "developer",
        "visible",
      ],
      [
        "tako/reveal-studio",
        "reveal-studio",
        "https://github.com/takos-inc/reveal-studio",
        "deploy/takoform-edge-v2",
        "edge",
        "productivity",
        "visible",
      ],
      [
        "tako/markmap",
        "markmap",
        "https://github.com/takos-inc/markmap",
        "deploy/takoform-edge-v2",
        "edge",
        "productivity",
        "visible",
      ],
      [
        "tako/css-grid-studio",
        "css-grid-studio",
        "https://github.com/takos-inc/css-grid-studio",
        "deploy/takoform-edge-v2",
        "edge",
        "design",
        "visible",
      ],
      [
        "tako/gltf-viewer",
        "gltf-viewer",
        "https://github.com/takos-inc/gltf-viewer",
        "deploy/takoform-edge-v2",
        "edge",
        "design",
        "visible",
      ],
      [
        "tako/font-inspector",
        "font-inspector",
        "https://github.com/takos-inc/font-inspector",
        "deploy/takoform-edge-v2",
        "edge",
        "design",
        "visible",
      ],
      [
        "tako/oklch-studio",
        "oklch-studio",
        "https://github.com/takos-inc/oklch-studio",
        "deploy/takoform-edge-v2",
        "edge",
        "design",
        "visible",
      ],
      [
        "tako/takos-git",
        "takos-git",
        "https://github.com/takos-inc/takos-git",
        "deploy/takoform-edge-v2",
        "edge",
        "developer",
        "visible",
      ],
      [
        "tako/takos-computer",
        "takos-computer",
        "https://github.com/takos-inc/takos-computer",
        "deploy/takoform-edge-v2",
        "edge",
        "tools",
        "in_development",
      ],
    ] as const;

    expect(emitted).toHaveLength(expectedRows.length);
    expect(statementsById.size).toBe(expectedRows.length);

    for (const [
      id,
      slug,
      git,
      path,
      provider,
      category,
      status,
    ] of expectedRows) {
      const statement = statementsById.get(id);
      expect(statement).toBeDefined();
      expect(statement).toContain(
        `VALUES ('${id}', 'tako', '${slug}', '${git}', '${git}', '${path}',`,
      );
      expect(statement).toContain(`'${provider}', '${category}',`);
      expect(statement).toContain(`'${status}',`);

      const row = emittedById.get(id);
      expect(row).toBeDefined();
      expect(row?.slug).toBe(slug);
      expect(row?.source).toEqual({ git, path });
      expect("ref" in (row?.source ?? {})).toBe(false);
      expect("releaseTag" in (row?.source ?? {})).toBe(false);
      expect("ref" in (row ?? {})).toBe(false);
      expect("releaseTag" in (row ?? {})).toBe(false);
      expect(row?.provider).toBe(provider);
      expect(row?.category).toBe(category);
      expect(row?.tags[0]).toBe(category);
      expect(row?.availability).toBe(status);
    }

    for (const source of OFFICIAL_SOURCES) {
      const row = emittedById.get(`${source.scope}/${source.slug}`);
      expect(row?.category).toBe(source.display.category);
    }

    expect(result.stdout).not.toContain("https://github.com/tako0614/");
    expect(result.stdout).toContain(
      "status=CASE WHEN listings.status IN ('hidden', 'hidden_in_development', 'moderated_hidden', 'moderated_hidden_in_development') THEN listings.status ELSE excluded.status END",
    );
  });

  test("keeps the reviewed manifest path when remote metadata disagrees", () => {
    expect(
      officialListingSource(
        {
          git: "https://github.com/takos-inc/takos.git",
          path: "deploy/opentofu",
        },
        {
          schemaVersion: "tcs.repo/v1",
          modulePath: "../redirected-by-remote-head",
        },
      ),
    ).toEqual({
      git: "https://github.com/takos-inc/takos.git",
      path: "deploy/opentofu",
    });
  });

  test("leaves release selection to the installer instead of pinning an unpublished tag", () => {
    expect(
      officialListingSource(
        {
          git: "https://github.com/takos-inc/takos-computer.git",
          path: ".",
        },
        {
          schemaVersion: "tcs.repo/v1",
          modulePath: ".",
          ref: "v2.1.4",
          releaseTag: "v2.1.4",
        },
      ),
    ).toEqual({
      git: "https://github.com/takos-inc/takos-computer.git",
      path: ".",
    });
  });

  test("does not apply root deployment semantics to an alternate module", () => {
    expect(
      officialListingMetadataOverrides(
        {
          git: "https://github.com/takos-inc/yurucommu.git",
          path: "deploy/takoform",
        },
        {
          schemaVersion: "tcs.repo/v1",
          modulePath: ".",
          provider: "cloudflare",
          kind: "worker",
          surface: "service",
          description: {
            ja: "リポジトリの説明",
            en: "Repository description",
          },
        },
      ),
    ).toEqual({
      description: {
        ja: "リポジトリの説明",
        en: "Repository description",
      },
    });
  });

  test("applies deployment semantics to the exact selected module", () => {
    expect(
      officialListingMetadataOverrides(
        {
          git: "https://github.com/takos-inc/takos.git",
          path: "deploy/opentofu",
        },
        {
          modulePath: "deploy/opentofu",
          badge: { ja: "すぐ試せる", en: "Quick start" },
          provider: "cloudflare",
          kind: "worker",
          surface: "service",
          category: "workspace",
        },
      ),
    ).toEqual({
      category: "workspace",
      kind: "worker",
      surface: "service",
      provider: "cloudflare",
    });
  });

  test("pins every official source to an immutable 40-char commit SHA without leaking ref onto TCS wire payloads", () => {
    expect(OFFICIAL_SOURCES).toHaveLength(46);
    for (const source of OFFICIAL_SOURCES) {
      expect(source.ref).toMatch(/^[0-9a-f]{40}$/u);
      expect(isImmutableGitRef(source.ref)).toBe(true);
      expect(source.releaseTag).toMatch(
        /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u,
      );
      expect(isImmutableGitRef(source.releaseTag)).toBe(true);
      const url = rawGithubUrl(source, ".well-known/tcs.json");
      expect(url).toContain(`/${source.ref}/.well-known/tcs.json`);
      expect(url).not.toContain("/HEAD/");
    }
    const sample = OFFICIAL_SOURCES[0]!;
    for (const badRef of ["HEAD", "main", "refs/heads/main", ""]) {
      expect(() =>
        rawGithubUrl({ ...sample, ref: badRef }, ".well-known/tcs.json"),
      ).toThrow(/immutable git ref/u);
    }
    const computer = OFFICIAL_SOURCES.find(
      (item) => item.slug === "takos-computer",
    )!;
    expect(computer.availability).toBe("in_development");
    expect(computer.display.description.en).toContain("Container/2.0.0");
  });
});
