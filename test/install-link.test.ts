import { describe, expect, test } from "bun:test";
import { buildInstallUrl } from "../web/src/lib/install-link.ts";
import type { Listing } from "../spec/listing.ts";
import type { ListingV2 } from "../spec/v2/listing.ts";

/**
 * Faithful replica of takosumi/dashboard/src/lib/install-link.ts
 * parseInstallPrefill acceptance rules (the store cannot import takosumi, so we
 * pin field-for-field compatibility here). If the real parser changes, this
 * replica should be updated in lockstep.
 */
function isSafeHttpsGitUrl(raw: string): boolean {
  const v = raw.trim();
  if (!v || /[\r\n\0]/.test(v)) return false;
  let url: URL;
  try {
    url = new URL(v);
  } catch {
    return false;
  }
  return url.protocol === "https:" && !url.username && !url.password;
}
function parseName(value: string | null): string | undefined {
  const n = value?.trim();
  if (!n || /[\r\n\0]/.test(n)) return undefined;
  return n.slice(0, 96);
}
function parseInstallPrefill(urlStr: string) {
  const p = new URL(urlStr).searchParams;
  const git = p.get("git") ?? "";
  if (!isSafeHttpsGitUrl(git)) return undefined;
  const vars: Record<string, string> = {};
  for (const [k, v] of p) {
    if (!k.startsWith("var.")) continue;
    const n = k.slice(4);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(n)) continue;
    if (/(secret|token|password|credential|private_?key|api_?key)/i.test(n))
      continue;
    if (v.length > 512 || /[\r\n\0]/.test(v)) continue;
    vars[n] = v;
  }
  return {
    git,
    ref: (p.get("ref") ?? "").trim(),
    path: (p.get("path") ?? "").trim(),
    name: parseName(p.get("name")),
    vars,
  };
}

const listing: Listing = {
  id: "x",
  scope: "test",
  slug: "x",
  source: {
    git: "https://github.com/o/r.git",
    path: "mod",
  },
  kind: "worker",
  surface: "service",
  provider: "cloudflare",
  category: "x",
  tags: [],
  suggestedName: "my-app",
  name: { ja: "", en: "App" },
  description: { ja: "", en: "" },
  badge: { ja: "", en: "" },
  createdAt: "",
  updatedAt: "",
};

describe("install-link", () => {
  test("a root-reviewed v2 handoff stays repository URL plus display name", () => {
    const v2: ListingV2 = {
      id: "test/app",
      scope: "test",
      slug: "app",
      source: { git: "https://github.com/o/r" },
      suggestedName: "my-app",
      name: { ja: "", en: "App" },
      description: { ja: "", en: "" },
      badge: { ja: "", en: "" },
      tags: ["demo"],
      createdAt: "",
      updatedAt: "",
    };
    const keys = [
      ...new URL(
        buildInstallUrl("https://takos.example.com", v2),
      ).searchParams.keys(),
    ];
    expect(keys).toEqual(["git", "name"]);
  });

  test("v2 handoff carries the module the listing reviewed", () => {
    const v2: ListingV2 = {
      id: "test/app",
      scope: "test",
      slug: "app",
      source: {
        git: "https://github.com/o/r",
        path: "deploy/opentofu/cloudflare",
      },
      suggestedName: "my-app",
      name: { ja: "", en: "App" },
      description: { ja: "", en: "" },
      badge: { ja: "", en: "" },
      createdAt: "",
      updatedAt: "",
    };
    const prefill = parseInstallPrefill(
      buildInstallUrl("https://takos.example.com", v2),
    )!;
    expect(prefill.git).toBe("https://github.com/o/r");
    expect(prefill.path).toBe("deploy/opentofu/cloudflare");
    expect(prefill.name).toBe("my-app");
  });

  test("a reviewed module opened from Store carries its read-only listing reference", () => {
    const reviewed: ListingV2 = {
      ...listing,
      id: "tako/yurucommu",
      scope: "tako",
      slug: "yurucommu",
      source: {
        git: "https://github.com/takos-inc/yurucommu.git",
        path: "deploy/takoform",
      },
    };
    const catalogPage = new URL(
      "https://store.example.com/tako/yurucommu?lang=ja#about",
    );
    const url = new URL(
      buildInstallUrl("https://takos.example.com", reviewed, catalogPage),
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      git: reviewed.source.git,
      path: "deploy/takoform",
      name: "my-app",
    });
    expect(Object.fromEntries(new URLSearchParams(url.hash.slice(1)))).toEqual({
      tcsBase: "https://store.example.com",
      tcsListing: "tako/yurucommu",
    });
    const root = new URL(
      buildInstallUrl(
        "https://takos.example.com",
        {
          ...reviewed,
          source: { git: reviewed.source.git },
        },
        catalogPage,
      ),
    );
    expect([...root.searchParams.keys()]).toEqual(["git", "name"]);
    expect(root.hash).toBe("");
  });

  test("builds an /install URL the real parser accepts and round-trips", () => {
    const url = buildInstallUrl("https://takos.example.com/", listing);
    expect(new URL(url).pathname).toBe("/install");
    const prefill = parseInstallPrefill(url);
    expect(prefill).toBeDefined();
    expect(prefill!.git).toBe("https://github.com/o/r.git");
    expect(prefill!.ref).toBe("");
    expect(prefill!.path).toBe("mod");
    expect(prefill!.name).toBe("my-app");
  });

  test("does not put setup defaults into the store handoff URL", () => {
    const url = buildInstallUrl("https://takos.example.com", listing);
    expect(
      [...new URL(url).searchParams.keys()].some((k) => k.startsWith("var.")),
    ).toBe(false);
    expect(parseInstallPrefill(url)!.vars).toEqual({});
  });

  test("cannot supply or override installer-owned install UX", () => {
    const untrustedListing = {
      ...listing,
      inputs: [{ name: "region", source: { kind: "user" } }],
      installExperience: {
        projections: [
          { kind: "service_name", variable: "attacker_controlled_name" },
        ],
      },
      outputAllowlist: [{ key: "token", from: "secret" }],
      installConfigId: "attacker-config",
    } as unknown as Listing;

    const url = new URL(
      buildInstallUrl("https://takos.example.com", untrustedListing),
    );
    expect([...url.searchParams.keys()].sort()).toEqual([
      "git",
      "name",
      "path",
    ]);
    expect(url.searchParams.get("git")).toBe(listing.source.git);
    expect(url.searchParams.get("path")).toBe(listing.source.path);
    expect(url.searchParams.get("name")).toBe(listing.suggestedName);
    expect(parseInstallPrefill(url.toString())!.vars).toEqual({});
    expect(url.toString()).not.toContain("attacker");
    expect(url.toString()).not.toContain("secret");
  });

  test("name is capped at 96 chars", () => {
    const long = { ...listing, suggestedName: "a".repeat(200) };
    const prefill = parseInstallPrefill(
      buildInstallUrl("https://takos.example.com", long),
    )!;
    expect(prefill.name!.length).toBe(96);
  });

  test("rejects non-http(s) Takosumi origins in buildInstallUrl", () => {
    for (const bad of [
      "javascript:alert(1)?",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "file:///etc/passwd",
      "://corrupt",
    ]) {
      expect(() => buildInstallUrl(bad, listing)).toThrow(TypeError);
    }
  });
});
