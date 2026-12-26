import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { canonicalTcsGitUrl } from "../spec/listing-source.ts";
import { OFFICIAL_SOURCES } from "../scripts/load-official-listings.ts";
import {
  assertStagingPathIdentity,
  parseStagingPathArgs,
} from "../scripts/deploy-staging-paths.ts";
import {
  applyStagingPathChangesToSnapshot,
  buildStagingPathCasSql,
  buildStagingPathChanges,
  STAGING_EDGE_STARTER_ID,
  STAGING_IN_DEVELOPMENT_ID,
  STAGING_LEGACY_EDGE_PATH,
  STAGING_TARGET_EDGE_PATH,
  type StagingPathDbRow,
  type StagingPathPublicListing,
} from "../scripts/staging-path-upgrade.ts";

function stagingFixture(): {
  rows: StagingPathDbRow[];
  publicListings: StagingPathPublicListing[];
} {
  const rows = OFFICIAL_SOURCES.map((source) => {
    const id = `${source.scope}/${source.slug}`;
    const git = canonicalTcsGitUrl(source.git)!;
    return {
      id,
      scope: source.scope,
      slug: source.slug,
      git,
      git_identity: git,
      path:
        id === STAGING_EDGE_STARTER_ID
          ? "examples/edge-starter"
          : STAGING_LEGACY_EDGE_PATH,
      name_en: source.display.name.en,
      publisher_id: "publisher_tako",
      publisher_handle: "tako",
      status: source.availability,
      updated_at: "2026-01-02T00:00:00.000Z",
    };
  });
  return {
    rows,
    publicListings: rows
      .filter((row) => row.status === "visible")
      .map((row) => ({
        id: String(row.id),
        git: String(row.git),
        path: String(row.path),
      })),
  };
}

function makeChanges(fixture: ReturnType<typeof stagingFixture>) {
  return buildStagingPathChanges({
    sources: OFFICIAL_SOURCES,
    dbRows: fixture.rows,
    publicListings: fixture.publicListings,
  });
}

function seedListings(rows: readonly StagingPathDbRow[]): Database {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE listings (
      id TEXT PRIMARY KEY, scope TEXT, slug TEXT, git TEXT, git_identity TEXT,
      path TEXT, status TEXT, publisher_handle TEXT, publisher_id TEXT,
      name_en TEXT, updated_at TEXT
    );
  `);
  const insert = db.query(
    "INSERT INTO listings (id,scope,slug,git,git_identity,path,status,publisher_handle,publisher_id,name_en,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
  );
  for (const row of rows) {
    insert.run(
      String(row.id),
      String(row.scope),
      String(row.slug),
      String(row.git),
      String(row.git_identity),
      String(row.path),
      String(row.status),
      String(row.publisher_handle),
      String(row.publisher_id),
      String(row.name_en),
      String(row.updated_at),
    );
  }
  return db;
}

describe("staging official listing path upgrade", () => {
  test("selects only 44 visible v1 paths and preserves Edge Starter + in-development", () => {
    const fixture = stagingFixture();
    const changes = makeChanges(fixture);
    expect(changes).toHaveLength(44);
    expect(changes.map((change) => change.id)).not.toContain(
      STAGING_EDGE_STARTER_ID,
    );
    expect(changes.map((change) => change.id)).not.toContain(
      STAGING_IN_DEVELOPMENT_ID,
    );

    const after = applyStagingPathChangesToSnapshot(
      fixture.rows,
      changes,
      "after",
    );
    const byId = new Map(after.map((row) => [String(row.id), row]));
    expect(byId.get(STAGING_EDGE_STARTER_ID)?.path).toBe(
      "examples/edge-starter",
    );
    expect(byId.get(STAGING_IN_DEVELOPMENT_ID)?.path).toBe(
      STAGING_LEGACY_EDGE_PATH,
    );
    for (const change of changes) {
      const before = fixture.rows.find((row) => row.id === change.id)!;
      expect(byId.get(change.id)?.path).toBe(STAGING_TARGET_EDGE_PATH);
      expect(byId.get(change.id)?.name_en).toBe(before.name_en);
      expect(byId.get(change.id)?.updated_at).toBe(before.updated_at);
    }
  });

  test("fails closed on owner/status/identity/projection/count drift", () => {
    const fixture = stagingFixture();
    const target = fixture.rows.find(
      (row) => row.status === "visible" && row.id !== STAGING_EDGE_STARTER_ID,
    )!;
    for (const [patch, expected] of [
      [{ publisher_handle: "other" }, /trusted owner/u],
      [{ status: "hidden" }, /status/u],
      [{ git_identity: "https://github.com/takos-inc/other" }, /URL identity/u],
      [{ path: STAGING_TARGET_EDGE_PATH }, /public projection/u],
    ] as const) {
      const dbRows = fixture.rows.map((row) =>
        row.id === target.id ? { ...row, ...patch } : row,
      );
      expect(() =>
        buildStagingPathChanges({
          sources: OFFICIAL_SOURCES,
          dbRows,
          publicListings: fixture.publicListings,
        }),
      ).toThrow(expected);
    }
    expect(() =>
      buildStagingPathChanges({
        sources: OFFICIAL_SOURCES,
        dbRows: fixture.rows.slice(1),
        publicListings: fixture.publicListings,
      }),
    ).toThrow(/D1 row count/u);
    expect(() =>
      buildStagingPathChanges({
        sources: OFFICIAL_SOURCES,
        dbRows: fixture.rows,
        publicListings: fixture.publicListings.slice(1),
      }),
    ).toThrow(/public listing count/u);
  });

  test("forward and rollback SQL are atomic, path-only CAS operations", () => {
    const fixture = stagingFixture();
    const changes = makeChanges(fixture);
    const forwardSql = buildStagingPathCasSql(changes, "forward");
    const rollbackSql = buildStagingPathCasSql(changes, "rollback");
    expect(forwardSql.match(/\bUPDATE listings\b/gu)).toHaveLength(1);
    expect(forwardSql).toContain("SET path = (SELECT new_path FROM eligible");
    expect(forwardSql).not.toContain(" OR ");
    for (const field of [
      "scope",
      "slug",
      "git",
      "git_identity",
      "publisher_id",
      "publisher_handle",
      "status",
    ]) {
      expect(forwardSql).toContain(`l.${field} IS r.${field}`);
    }
    expect(forwardSql).toContain("l.path IS r.old_path");
    expect(forwardSql).toContain("= 44;");
    expect(forwardSql).not.toContain("updated_at");
    expect(forwardSql).not.toContain("name_en");
    expect(forwardSql).not.toContain(`${STAGING_EDGE_STARTER_ID}'`);
    expect(forwardSql).not.toContain(`${STAGING_IN_DEVELOPMENT_ID}'`);
    expect(rollbackSql).toContain(
      "'deploy/takoform-edge-v2', 'deploy/takoform-edge-v1'",
    );
    expect(() =>
      buildStagingPathCasSql([...changes.slice(1), changes[1]!], "forward"),
    ).toThrow(/distinct/u);

    const db = seedListings(fixture.rows);
    try {
      db.query("UPDATE listings SET status = 'hidden' WHERE id = ?").run(
        changes[0]!.id,
      );
      expect(db.query(forwardSql).run().changes).toBe(0);
      expect(
        (
          db
            .query("SELECT path FROM listings WHERE id = ?")
            .get(changes[1]!.id) as { path: string }
        ).path,
      ).toBe(STAGING_LEGACY_EDGE_PATH);

      db.query("UPDATE listings SET status = 'visible' WHERE id = ?").run(
        changes[0]!.id,
      );
      expect(db.query(forwardSql).run().changes).toBe(44);
      expect(db.query(forwardSql).run().changes).toBe(0);
      expect(db.query(rollbackSql).run().changes).toBe(44);
      expect(
        (
          db
            .query("SELECT path FROM listings WHERE id = ?")
            .get(changes[0]!.id) as { path: string }
        ).path,
      ).toBe(STAGING_LEGACY_EDGE_PATH);
    } finally {
      db.close();
    }
  });

  test("defaults to read-only plan and requires a reviewed digest for apply/rollback", () => {
    const digest = "a".repeat(64);
    expect(parseStagingPathArgs([])).toEqual({ action: "plan" });
    expect(parseStagingPathArgs(["--plan"])).toEqual({ action: "plan" });
    expect(parseStagingPathArgs(["--apply", "--plan-sha256", digest])).toEqual({
      action: "apply",
      planSha256: digest,
    });
    expect(
      parseStagingPathArgs(["--rollback", "--plan-sha256", digest]),
    ).toEqual({
      action: "rollback",
      planSha256: digest,
    });
    expect(() => parseStagingPathArgs(["--apply"])).toThrow(
      /reviewed-plan-digest/u,
    );
  });

  test("accepts only the fixed staging Worker, D1, origin, and host binding", () => {
    const realized = {
      workerName: "takosumi-store-staging",
      databaseName: "takosumi-store-staging-db",
      configOrigin: "https://store-staging.takosumi.com",
      routeHostnames: ["store-staging.takosumi.com"],
    };
    expect(
      assertStagingPathIdentity(realized, "https://store-staging.takosumi.com"),
    ).toBe("https://store-staging.takosumi.com");
    expect(() =>
      assertStagingPathIdentity(
        { ...realized, workerName: "takosumi-store" },
        "https://store-staging.takosumi.com",
      ),
    ).toThrow(/exact takosumi-store-staging identity/u);
    expect(() =>
      assertStagingPathIdentity(realized, "https://store.takosumi.com"),
    ).toThrow(/exact takosumi-store-staging identity/u);
  });
});
