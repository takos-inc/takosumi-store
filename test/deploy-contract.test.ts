import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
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
import { delimiter } from "node:path";
import { describe, expect, test } from "bun:test";
import {
  assertSharedStagingGrantBinding,
  canonicalCollisionAuditSql,
  migrationManifest,
  migrationConfigSource,
  requireMigrationPrefix,
  parseRealizedConfig,
  realizedOrigin,
  sha256,
  verifySchemaMigrationProjection,
} from "../scripts/deploy-runtime.mjs";

const repo = join(import.meta.dir, "..");

describe("Store deploy entrypoint", () => {
  test("rejects malformed release commands before invoking any provider or owner gate", () => {
    const fixture = mkdtempSync(join(tmpdir(), "store-deploy-cli-"));
    const bin = join(fixture, "bin");
    const calls = join(fixture, "calls");
    const fixtureRepo = join(fixture, "repo");
    mkdirSync(bin);
    mkdirSync(join(fixtureRepo, "scripts"), { recursive: true });
    mkdirSync(join(fixtureRepo, "spec"));
    for (const file of [
      "scripts/deploy.mjs",
      "scripts/deploy-runtime.mjs",
      "scripts/store-release-exposure.ts",
      "spec/listing-source.ts",
    ])
      copyFileSync(join(repo, file), join(fixtureRepo, file));
    writeFileSync(
      join(bin, "bun"),
      '#!/bin/sh\nprintf "bun %s\\n" "$*" >> "$CALLS"\n',
    );
    chmodSync(join(bin, "bun"), 0o755);
    try {
      const env = {
        ...process.env,
        PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
        CALLS: calls,
        TAKOSUMI_STORE_WRANGLER_CONFIG: "",
        TAKOSUMI_STORE_PUBLIC_ORIGIN: "",
        CLOUDFLARE_API_TOKEN: "",
        CF_API_TOKEN: "",
      };
      const invalid = [
        [],
        ["--contract", "takosumi-store-worker"],
        ["takosumi-store-worker"],
        ["takosumi-store-worker", "apply", "--dry-run"],
        ["takosumi-store-worker", "open"],
        ["takosumi-store-worker", "open", "--version", "latest"],
        ["takosumi-store-worker", "close", "--version", "a"],
        ["takosumi-store-worker", "--contract"],
        ["takosumi-store-worker", "--dry-run", "--dry-run"],
        ["takosumi-store-worker", "--dryrun"],
        ["--dry-run", "takosumi-store-worker"],
        ["takosumi-store-worker", "takosumi-store-schema-current"],
        ["takosumi-store-staging-code", "--dry-run"],
        ["takosumi-store-official-listings", "--plan"],
        ["takosumi-store-schema-current", "--dry-run"],
        ["takosumi-store-staging-paths", "--plan", "--apply"],
        ["takosumi-store-staging-paths", "--apply", "--plan-sha256", "a"],
        [
          "takosumi-store-staging-paths",
          "--plan-sha256",
          "a".repeat(64),
          "--apply",
        ],
        [
          "takosumi-store-staging-paths",
          "--apply",
          "--plan-sha256",
          "a".repeat(64),
          "--rollback",
        ],
      ];
      for (const args of invalid) {
        const result = spawnSync(
          process.execPath,
          [join(fixtureRepo, "scripts/deploy.mjs"), ...args],
          {
            cwd: fixtureRepo,
            env,
            encoding: "utf8",
          },
        );
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("usage: bun run deploy");
        expect(existsSync(calls)).toBe(false);
      }
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  test("worker dry-run builds a local candidate without remote reads or publication", () => {
    const fixture = mkdtempSync(join(tmpdir(), "store-deploy-candidate-"));
    const fixtureRepo = join(fixture, "repo");
    const calls = join(fixture, "calls");
    const bin = join(fixture, "bin");
    const config = join(fixture, "operator.toml");
    for (const directory of [
      fixtureRepo,
      bin,
      join(fixtureRepo, "scripts"),
      join(fixtureRepo, "spec"),
      join(fixtureRepo, "src/backend"),
      join(fixtureRepo, "dist"),
      join(fixtureRepo, "migrations"),
      join(fixtureRepo, "node_modules/.bin"),
    ])
      mkdirSync(directory, { recursive: true });
    for (const file of [
      "scripts/deploy.mjs",
      "scripts/deploy-runtime.mjs",
      "scripts/store-release-exposure.ts",
      "spec/listing-source.ts",
    ])
      copyFileSync(join(repo, file), join(fixtureRepo, file));
    writeFileSync(
      join(fixtureRepo, "src/backend/index.ts"),
      'export default { fetch() { return new Response("ok"); } };\n',
    );
    writeFileSync(join(fixtureRepo, "dist/index.html"), "<h1>fixture</h1>\n");
    writeFileSync(join(fixtureRepo, "migrations/0001.sql"), "SELECT 1;\n");
    writeFileSync(join(fixtureRepo, "package.json"), '{"version":"0.0.0"}\n');
    const wrangler = join(fixtureRepo, "node_modules/.bin/wrangler");
    writeFileSync(
      wrangler,
      '#!/bin/sh\n[ -z "$CLOUDFLARE_API_TOKEN" ] && [ -z "$CF_API_TOKEN" ] && [ -z "$CLOUDFLARE_ACCOUNT_ID" ] && [ -z "$EXTRA_SECRET" ] || exit 22\n[ "$WRANGLER_SEND_METRICS" = false ] && [ "$WRANGLER_HIDE_BANNER" = true ] && [ "$CLOUDFLARE_CF_FETCH_ENABLED" = false ] || exit 23\nprintf "wrangler %s\\n" "$*" >> "$CALLS"\n[ "$1" = deploy ] || exit 20\nshift\nwhile [ "$#" -gt 0 ]; do\n  if [ "$1" = --outdir ]; then shift; mkdir -p "$1"; printf "export default {};\\n" > "$1/index.js"; exit 0; fi\n  shift\ndone\nexit 21\n',
    );
    chmodSync(wrangler, 0o755);
    writeFileSync(
      join(bin, "bun"),
      '#!/bin/sh\n[ -z "$CLOUDFLARE_API_TOKEN" ] && [ -z "$CF_API_TOKEN" ] && [ -z "$CLOUDFLARE_ACCOUNT_ID" ] && [ -z "$EXTRA_SECRET" ] || exit 22\n[ "$WRANGLER_SEND_METRICS" = false ] && [ "$WRANGLER_HIDE_BANNER" = true ] && [ "$CLOUDFLARE_CF_FETCH_ENABLED" = false ] || exit 23\nprintf "bun %s\\n" "$*" >> "$CALLS"\nif [ "$SWITCH_HEAD_DURING_CHECK" = 1 ]; then git -C "$FIXTURE_REPO" -c user.name=Fixture -c user.email=fixture@example.test commit --allow-empty -qm switched; fi\n',
    );
    chmodSync(join(bin, "bun"), 0o755);
    const configSource = [
      'name = "store-preview"',
      "[vars]",
      'APP_URL = "https://store-preview.takosumi.test"',
      "[[d1_databases]]",
      'binding = "DB"',
      'database_name = "preview-db"',
      'database_id = "fixture-db-id"',
      'migrations_dir = "../migrations"',
      "[[routes]]",
      'pattern = "store-preview.takosumi.test"',
      "",
    ].join("\n");
    writeFileSync(config, configSource);
    try {
      execFileSync("git", ["init", "-q"], { cwd: fixtureRepo });
      execFileSync("git", ["add", "."], { cwd: fixtureRepo });
      execFileSync(
        "git",
        [
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.test",
          "commit",
          "-qm",
          "fixture",
        ],
        { cwd: fixtureRepo },
      );
      const env = {
        ...process.env,
        PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
        CALLS: calls,
        FIXTURE_REPO: fixtureRepo,
        TMPDIR: fixture,
        CLOUDFLARE_API_TOKEN: "fixture-token",
        CF_API_TOKEN: "fixture-token",
        CLOUDFLARE_ACCOUNT_ID: "fixture-account",
        EXTRA_SECRET: "fixture-secret",
        WRANGLER_SEND_METRICS: "true",
        WRANGLER_HIDE_BANNER: "false",
        CLOUDFLARE_CF_FETCH_ENABLED: "true",
        TAKOSUMI_STORE_WRANGLER_CONFIG: config,
        TAKOSUMI_STORE_PUBLIC_ORIGIN: "https://store-preview.takosumi.test",
        TAKOSUMI_STORE_WORKER_CONFIG_SHA256: sha256(configSource),
        TAKOSUMI_STORE_EXPECTED_WORKER: "store-preview",
        TAKOSUMI_STORE_EXPECTED_DATABASE_ID: "fixture-db-id",
      };
      const normalEnv = {
        ...env,
        CLOUDFLARE_API_TOKEN: "",
        CF_API_TOKEN: "",
        CLOUDFLARE_ACCOUNT_ID: "",
        EXTRA_SECRET: "",
        WRANGLER_SEND_METRICS: "false",
        WRANGLER_HIDE_BANNER: "true",
        CLOUDFLARE_CF_FETCH_ENABLED: "false",
      };
      for (const overrides of [
        { TAKOSUMI_STORE_WORKER_CONFIG_SHA256: "0".repeat(64) },
        { TAKOSUMI_STORE_EXPECTED_WORKER: "wrong-worker" },
        { TAKOSUMI_STORE_EXPECTED_DATABASE_ID: "wrong-db" },
      ]) {
        const rejected = spawnSync(
          process.execPath,
          [
            join(fixtureRepo, "scripts/deploy.mjs"),
            "takosumi-store-worker",
            "--dry-run",
          ],
          { cwd: fixtureRepo, env: { ...env, ...overrides }, encoding: "utf8" },
        );
        expect(rejected.status).toBe(1);
        expect(existsSync(calls)).toBe(false);
      }
      writeFileSync(join(fixtureRepo, "dirty"), "untracked\n");
      const dirty = spawnSync(
        process.execPath,
        [
          join(fixtureRepo, "scripts/deploy.mjs"),
          "takosumi-store-worker",
          "--dry-run",
        ],
        { cwd: fixtureRepo, env, encoding: "utf8" },
      );
      expect(dirty.status).toBe(1);
      expect(existsSync(calls)).toBe(false);
      rmSync(join(fixtureRepo, "dirty"));
      const result = spawnSync(
        process.execPath,
        [
          join(fixtureRepo, "scripts/deploy.mjs"),
          "takosumi-store-worker",
          "--dry-run",
        ],
        {
          cwd: fixtureRepo,
          env,
          encoding: "utf8",
        },
      );
      expect(result.status).toBe(0);
      const candidate = JSON.parse(
        result.stdout.slice(result.stdout.lastIndexOf("\n{") + 1),
      );
      expect(candidate).toMatchObject({
        kind: "takos.deploy-candidate@v1",
        target: "cloudflare-worker:store-preview",
        databaseId: "fixture-db-id",
        status: "LOCAL_ONLY",
        configSha256: sha256(configSource),
      });
      expect(candidate.bundleDigest).toBe(
        sha256(readFileSync(candidate.bundlePath, "utf8")),
      );
      expect(candidate.assetsDigest).toMatch(/^[a-f0-9]{64}$/);
      expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual([
        "bun run check",
        expect.stringContaining("wrangler deploy"),
      ]);
      expect(readFileSync(calls, "utf8")).toContain("--dry-run");
      expect(readFileSync(calls, "utf8")).not.toMatch(
        /d1|deployments|versions|--no-bundle/,
      );

      writeFileSync(calls, "");
      for (const [args, expected] of [
        [
          ["takosumi-store-staging-paths"],
          "bun scripts/deploy-staging-paths.ts",
        ],
        [
          ["takosumi-store-staging-paths", "--plan"],
          "bun scripts/deploy-staging-paths.ts --plan",
        ],
        [
          [
            "takosumi-store-staging-paths",
            "--apply",
            "--plan-sha256",
            "a".repeat(64),
          ],
          `bun scripts/deploy-staging-paths.ts --apply --plan-sha256 ${"a".repeat(64)}`,
        ],
        [
          ["takosumi-store-official-listings"],
          "bun scripts/deploy-official-listings.ts",
        ],
      ] as const) {
        const dispatch = spawnSync(
          process.execPath,
          [join(fixtureRepo, "scripts/deploy.mjs"), ...args],
          {
            cwd: fixtureRepo,
            env: normalEnv,
            encoding: "utf8",
          },
        );
        expect(dispatch.status).toBe(0);
        expect(readFileSync(calls, "utf8").trim().split("\n").at(-1)).toBe(
          expected,
        );
      }
      for (const args of [
        ["takosumi-store-worker", "apply"],
        ["takosumi-store-staging-code"],
      ]) {
        writeFileSync(calls, "");
        const dispatch = spawnSync(
          process.execPath,
          [join(fixtureRepo, "scripts/deploy.mjs"), ...args],
          { cwd: fixtureRepo, env: normalEnv, encoding: "utf8" },
        );
        expect(dispatch.status).toBe(1);
        expect(readFileSync(calls, "utf8")).toContain("wrangler d1 execute");
        expect(readFileSync(calls, "utf8")).not.toContain("wrangler deploy");
      }
      writeFileSync(calls, "");
      const switched = spawnSync(
        process.execPath,
        [
          join(fixtureRepo, "scripts/deploy.mjs"),
          "takosumi-store-worker",
          "--dry-run",
        ],
        {
          cwd: fixtureRepo,
          env: { ...env, SWITCH_HEAD_DURING_CHECK: "1" },
          encoding: "utf8",
        },
      );
      expect(switched.status).toBe(1);
      expect(switched.stderr).toContain(
        "source commit changed during candidate preparation",
      );
      expect(readFileSync(calls, "utf8")).toContain("wrangler deploy");
      expect(readFileSync(calls, "utf8")).not.toMatch(
        /d1|deployments|versions|--no-bundle/,
      );
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });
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
