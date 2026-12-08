import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  officialListingMetadataOverrides,
  officialListingSource,
} from "../scripts/official-listing-source.ts";

describe("official listing source authority", () => {
  test("official listing SQL retains each reviewed root and nested module path", () => {
    const result = spawnSync(
      process.execPath,
      ["scripts/load-official-listings.ts"],
      {
        cwd: process.cwd(),
        encoding: "utf8",
        env: {
          ...process.env,
          TAKOSUMI_STORE_OFFICIAL_METADATA_MODE: "manifest-only",
          TAKOSUMI_STORE_ICON_REHOST: "",
          TAKOSUMI_STORE_OFFICIAL_LOCAL_REPO_ROOT: "",
        },
      },
    );
    expect(result.status).toBe(0);

    for (const [id, slug, git, path] of [
      [
        "tako/takos-storage",
        "takos-storage",
        "https://github.com/tako0614/takos-storage",
        ".",
      ],
      [
        "tako/takos-git",
        "takos-git",
        "https://github.com/tako0614/takos-git",
        ".",
      ],
      [
        "tako/takos-office",
        "takos-office",
        "https://github.com/tako0614/takos-office",
        ".",
      ],
      [
        "tako/takos-computer",
        "takos-computer",
        "https://github.com/tako0614/takos-computer",
        ".",
      ],
      [
        "tako/yurucommu",
        "yurucommu",
        "https://github.com/tako0614/yurucommu",
        "deploy/takoform",
      ],
      [
        "tako/takos",
        "takos",
        "https://github.com/tako0614/takos",
        "deploy/opentofu/cloudflare",
      ],
    ]) {
      expect(result.stdout).toContain(
        `VALUES ('${id}', 'tako', '${slug}', '${git}', '${git}', '${path}',`,
      );
    }
  });

  test("keeps the reviewed manifest path when remote metadata disagrees", () => {
    expect(
      officialListingSource(
        {
          git: "https://github.com/tako0614/takos.git",
          path: "deploy/opentofu",
        },
        {
          schemaVersion: "tcs.repo/v1",
          modulePath: "../redirected-by-remote-head",
        },
      ),
    ).toEqual({
      git: "https://github.com/tako0614/takos.git",
      path: "deploy/opentofu",
    });
  });

  test("leaves release selection to the installer instead of pinning an unpublished tag", () => {
    expect(
      officialListingSource(
        {
          git: "https://github.com/tako0614/takos-computer.git",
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
      git: "https://github.com/tako0614/takos-computer.git",
      path: ".",
    });
  });

  test("does not apply root deployment semantics to an alternate module", () => {
    expect(
      officialListingMetadataOverrides(
        {
          git: "https://github.com/tako0614/yurucommu.git",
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
          git: "https://github.com/tako0614/takos.git",
          path: "deploy/opentofu",
        },
        {
          modulePath: "deploy/opentofu",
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
});
