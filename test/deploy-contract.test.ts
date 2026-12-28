import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
  assertSharedStagingGrantBinding,
  canonicalCollisionAuditSql,
  migrationManifest,
  migrationConfigSource,
  requireMigrationPrefix,
  parseRealizedConfig,
  realizedOrigin,
  verifySchemaMigrationProjection,
} from "../scripts/deploy-runtime.mjs";

const repo = join(import.meta.dir, "..");

describe("Store deploy entrypoint", () => {
  test("answers the contract without touching a target", () => {
    const raw = execFileSync("bun", ["run", "deploy", "--", "--contract"], {
      cwd: repo,
      encoding: "utf8",
    });
    const contract = JSON.parse(raw.slice(raw.indexOf("{"))) as {
      surfaces: {
        surface: string;
        target?: string;
        triggers: string[];
        requiresEnv?: string[];
      }[];
    };
    const worker = contract.surfaces.find(
      (entry) => entry.surface === "takosumi-store-worker",
    );
    const stagingCode = contract.surfaces.find(
      (entry) => entry.surface === "takosumi-store-staging-code",
    );
    const schema = contract.surfaces.find(
      (entry) => entry.surface === "takosumi-store-schema-current",
    );
    const stagingPaths = contract.surfaces.find(
      (entry) => entry.surface === "takosumi-store-staging-paths",
    );
    expect(worker?.triggers).toEqual([]);
    expect(stagingCode?.triggers).toEqual([]);
    expect(stagingPaths?.triggers).toEqual([]);
    expect(stagingPaths?.target).toBe(
      "cloudflare-d1:takosumi-store-staging-db:listing-paths",
    );
    expect(stagingPaths?.requiresEnv).toContain(
      "TAKOSUMI_STORE_STAGING_PATHS_STATE_DIR",
    );
    expect(schema?.triggers).toEqual(["irreversible", "authority"]);
  });

  test("uses the realized staging config for both worker and origin", () => {
    const realized = parseRealizedConfig(`
name = "store-staging-a"
[vars]
APP_URL = "https://staging-a.takosumi.example.net"
[[d1_databases]]
binding = "DB"
database_name = "store-staging-a-db"
database_id = "stage-a"
[[routes]]
pattern = "staging-a.takosumi.example.net"
`);
    expect(realized.workerName).toBe("store-staging-a");
    expect(realized.configOrigin).toBe(
      "https://staging-a.takosumi.example.net",
    );
    expect(realized.databaseId).toBe("stage-a");
    expect(() =>
      realizedOrigin("http://staging-a.takosumi.example.net"),
    ).toThrow("HTTPS");
    expect(
      readFileSync(join(repo, "scripts/deploy.mjs"), "utf8"),
    ).not.toContain("--name");
    const source = readFileSync(join(repo, "scripts/deploy.mjs"), "utf8");
    const workerImplementation = source.slice(
      source.indexOf("async function deployWorker"),
      source.indexOf("function assertReviewIdentity"),
    );
    expect(workerImplementation).not.toContain("store.takosumi.com");
  });

  test("requires the exact grant status service only for shared Store staging", () => {
    const stagingBase = [
      'name = "takosumi-store-staging"',
      "[vars]",
      'APP_URL = "https://store-staging.takosumi.com"',
      "[[d1_databases]]",
      'binding = "DB"',
      'database_name = "takosumi-store-staging-db"',
      'database_id = "stage-db"',
      "[[routes]]",
      'pattern = "store-staging.takosumi.com"',
    ].join("\n");
    expect(() =>
      assertSharedStagingGrantBinding(parseRealizedConfig(stagingBase)),
    ).toThrow("requires FEDERATED_GRANT_STATUS");

    const ready = parseRealizedConfig(
      [
        stagingBase,
        "[[services]]",
        'binding = "FEDERATED_GRANT_STATUS"',
        'service = "takosumi-auth-staging"',
        'entrypoint = "AccountsFederatedGrantStatus"',
      ].join("\n"),
    );
    expect(() => assertSharedStagingGrantBinding(ready)).not.toThrow();
    expect(() =>
      assertSharedStagingGrantBinding({
        ...ready,
        serviceBindings: [...ready.serviceBindings, ...ready.serviceBindings],
      }),
    ).toThrow("requires FEDERATED_GRANT_STATUS");

    const isolated = parseRealizedConfig(
      stagingBase
        .replaceAll("takosumi-store-staging", "takosumi-store-preview")
        .replaceAll(
          "https://store-staging.takosumi.com",
          "https://store-preview.takosumi.com",
        )
        .replaceAll("store-staging.takosumi.com", "store-preview.takosumi.com"),
    );
    expect(() => assertSharedStagingGrantBinding(isolated)).not.toThrow();
    expect(() =>
      assertSharedStagingGrantBinding({
        ...ready,
        workerName: "takosumi-store-preview",
      }),
    ).toThrow("exact Worker and origin identity");
  });

  test("network-gates official listing updates without adding the gate to staging deploys", () => {
    const officialDeploy = readFileSync(
      join(repo, "scripts/deploy-official-listings.ts"),
      "utf8",
    );
    const sourceGate = officialDeploy.indexOf(
      '"scripts/check-catalog-conformance.ts"',
    );
    const listingMaterialization = officialDeploy.indexOf(
      '"scripts/load-official-listings.ts"',
      sourceGate,
    );
    expect(sourceGate).toBeGreaterThan(-1);
    expect(listingMaterialization).toBeGreaterThan(sourceGate);
    expect(officialDeploy).toContain('"--include-in-development"');
    expect(officialDeploy).toContain('"--require-immutable-ref"');

    const deployEntrypoint = readFileSync(
      join(repo, "scripts/deploy.mjs"),
      "utf8",
    );
    const stagingDispatch = deployEntrypoint.indexOf(
      "} else if (requestedSurface === STAGING.surface)",
    );
    const nextDispatch = deployEntrypoint.indexOf("} else {", stagingDispatch);
    expect(stagingDispatch).toBeGreaterThan(-1);
    expect(nextDispatch).toBeGreaterThan(stagingDispatch);
    expect(deployEntrypoint.slice(stagingDispatch, nextDispatch)).not.toContain(
      "deploy-official-listings.ts",
    );
  });

  test("dispatches staging path plan/apply/rollback to its isolated operator", () => {
    const source = readFileSync(join(repo, "scripts/deploy.mjs"), "utf8");
    expect(source).toContain(
      'const STAGING_PATHS = { surface: "takosumi-store-staging-paths" };',
    );
    expect(source).toContain(
      '"scripts/deploy-staging-paths.ts", ...rawArguments.slice(1)',
    );
    const stagingPathDispatch = source.slice(
      source.indexOf("if (requestedSurface === STAGING_PATHS.surface)"),
      source.indexOf(
        "} else if (requestedSurface === L.surface)",
        source.indexOf("if (requestedSurface === STAGING_PATHS.surface)"),
      ),
    );
    expect(stagingPathDispatch).toContain("scripts/deploy-staging-paths.ts");
    expect(stagingPathDispatch).not.toContain(
      "scripts/deploy-official-listings.ts",
    );
  });

  test("replays Wrangler's executable outdir bundle without rebundling", () => {
    const wrangler = join(repo, "node_modules/.bin/wrangler");
    expect(existsSync(wrangler)).toBe(true);
    const fixture = mkdtempSync(
      join(tmpdir(), "takosumi-store-wrangler-test-"),
    );
    const assets = join(fixture, "assets");
    const firstOutdir = join(fixture, "first");
    const secondOutdir = join(fixture, "second");
    mkdirSync(assets, { mode: 0o700 });
    mkdirSync(firstOutdir, { mode: 0o700 });
    mkdirSync(secondOutdir, { mode: 0o700 });
    writeFileSync(
      join(fixture, "index.js"),
      'export default { fetch() { return new Response("ok"); } };\n',
    );
    writeFileSync(join(assets, "index.html"), "<!doctype html>fixture\n");
    try {
      const common = [
        "--assets",
        assets,
        "--dry-run",
        "--config",
        join(repo, "wrangler.toml"),
      ];
      execFileSync(
        wrangler,
        [
          "deploy",
          join(fixture, "index.js"),
          ...common,
          "--outdir",
          firstOutdir,
        ],
        { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
      const bundles = readdirSync(firstOutdir).filter(
        (name) => name === "index.js",
      );
      expect(bundles).toEqual(["index.js"]);
      const firstBundle = join(firstOutdir, "index.js");
      execFileSync(
        wrangler,
        [
          "deploy",
          firstBundle,
          "--no-bundle",
          ...common,
          "--outdir",
          secondOutdir,
        ],
        { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
      expect(readFileSync(firstBundle)).toEqual(
        readFileSync(join(secondOutdir, "index.js")),
      );
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  test("collision preflight is read-only and blocks canonical duplicates", () => {
    const sql = canonicalCollisionAuditSql();
    expect(sql).toContain("GROUP BY git_identity HAVING COUNT(*) > 1");
    expect(sql).toContain("'collision'");
    expect(sql).toMatch(/^WITH RECURSIVE/);
    expect(sql).not.toMatch(/\b(?:ALTER|CREATE|DROP|INSERT|UPDATE|DELETE)\b/u);
  });

  test("the ledger view accepts the checked-in path and changes only one literal assignment", () => {
    const dir = "/workspace/$1/migrations";
    const source = `[[d1_databases]]\r\n  migrations_dir = "${dir}"  \r\nbinding = "DB"\r\n`;
    expect(migrationConfigSource(source, dir)).toBe(source);
    expect(
      migrationConfigSource(source.replace(`"${dir}"`, "'../migrations'"), dir),
    ).toBe(source);
    expect(() => migrationConfigSource("", dir)).toThrow();
    expect(() => migrationConfigSource(source + source, dir)).toThrow();
    expect(() =>
      migrationConfigSource(source.replace('"DB"', '"OTHER"'), dir),
    ).toThrow();
    expect(() => migrationConfigSource(source, "relative")).toThrow();
  });

  test("requires the exact pending suffix and reviews its canonical manifest", () => {
    const pending = requireMigrationPrefix(
      [
        "0001_init.sql",
        "0007_listing_authority_boundary.sql",
        "0009_v2_git_identity.sql",
      ],
      [{ name: "0001_init.sql" }],
    );
    expect(pending).toEqual([
      "0007_listing_authority_boundary.sql",
      "0009_v2_git_identity.sql",
    ]);
    const manifest = migrationManifest(
      pending.map((name) => ({ name, bytes: `${name}\n` })),
    );
    expect(manifest).toContain('"name":"0007_listing_authority_boundary.sql"');
    expect(() =>
      requireMigrationPrefix(
        ["0001_init.sql", "0007_listing_authority_boundary.sql"],
        [
          { name: "0001_init.sql" },
          { name: "0007_listing_authority_boundary.sql" },
        ],
      ),
    ).toThrow("already contains");
  });

  test("only projects rows for migrations in the pending suffix", () => {
    const beforeListings = [
      { id: "listing", git: "https://github.com/tako/store", path: "" },
    ];
    const afterListings = [
      {
        ...beforeListings[0],
        git_identity: "https://github.com/tako/store",
      },
    ];
    const retainedReport = {
      id: "report",
      listing_id: "listing",
      reporter_key: "opaque-key",
      reason_digest: "digest",
      reason: "reason",
      status: "open",
      created_at: "2026-01-01T00:00:00Z",
    };
    expect(
      verifySchemaMigrationProjection({
        pendingMigrations: ["0009_v2_git_identity.sql"],
        beforeListings,
        afterListings,
        beforeReports: [retainedReport],
        afterReports: [{ ...retainedReport }],
        beforeReportRateLimits: [
          {
            reporter_key: "opaque-key",
            bucket_start: "2026-01-01T00:00:00Z",
            count: 1,
          },
        ],
        afterReportRateLimits: [
          {
            reporter_key: "opaque-key",
            bucket_start: "2026-01-01T00:00:00Z",
            count: 1,
          },
        ],
      }),
    ).toMatchObject({ listings: 1, reports: 1, reportRateLimits: 1 });

    expect(() =>
      verifySchemaMigrationProjection({
        pendingMigrations: ["0008_moderation_limits.sql"],
        beforeListings: null,
        afterListings: null,
        beforeReports: [
          {
            id: "report",
            listing_id: "listing",
            reporter_sub: "sub",
            reason: "reason",
            status: "open",
            created_at: "2026-01-01T00:00:00Z",
          },
        ],
        afterReports: [
          {
            id: "report",
            listing_id: "listing",
            reporter_key: "legacy:report",
            reason_digest: "",
            reason: "reason",
            status: "open",
            created_at: "2026-01-01T00:00:00Z",
          },
          {
            id: "unexpected",
            listing_id: "listing",
            reporter_key: "legacy:unexpected",
            reason_digest: "",
            reason: "reason",
            status: "open",
            created_at: "2026-01-01T00:00:00Z",
          },
        ],
      }),
    ).toThrow("row count changed");
  });
});
