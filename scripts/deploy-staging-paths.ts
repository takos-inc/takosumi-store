#!/usr/bin/env bun

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";
import { canonicalTcsGitUrl } from "../spec/listing-source.ts";
import { OFFICIAL_SOURCES } from "./load-official-listings.ts";
import {
  applyStagingPathChangesToSnapshot,
  buildStagingPathCasSql,
  buildStagingPathChanges,
  stableJson,
  type StagingPathChange,
  type StagingPathDbRow,
  type StagingPathPublicListing,
  type StagingPathSource,
} from "./staging-path-upgrade.ts";
import {
  assertPrivateStateDirectory,
  parseRealizedConfig,
  realizedOrigin,
} from "./deploy-runtime.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WRANGLER = resolve(repo, "node_modules/.bin/wrangler");
const SURFACE = "takosumi-store-staging-paths";
const CONFIG_ENV = "TAKOSUMI_STORE_WRANGLER_CONFIG";
const ORIGIN_ENV = "TAKOSUMI_STORE_PUBLIC_ORIGIN";
const STATE_ENV = "TAKOSUMI_STORE_STAGING_PATHS_STATE_DIR";
const STAGING_WORKER = "takosumi-store-staging";
const STAGING_DATABASE = "takosumi-store-staging-db";
const STAGING_ORIGIN = "https://store-staging.takosumi.com";
const SQL_SELECT = "SELECT * FROM listings ORDER BY id";
const PLAN_KIND = "takosumi.store.staging-path-upgrade-plan/v1";
const PLAN_HASH = /^[a-f0-9]{64}$/u;

export interface StagingPathRealizedConfig {
  readonly workerName: string;
  readonly databaseName: string;
  readonly configOrigin: string;
  readonly routeHostnames: readonly string[];
}

interface StagingIdentity {
  readonly configPath: string;
  readonly configSha256: string;
  readonly databaseId: string;
  readonly origin: string;
  readonly stateRoot: string;
  readonly sourceCommit: string;
  readonly sourceManifestSha256: string;
}

interface StagingPathPlan {
  readonly kind: typeof PLAN_KIND;
  readonly planSha256: string;
  readonly sourceCommit: string;
  readonly sourceManifestSha256: string;
  readonly configSha256: string;
  readonly databaseId: string;
  readonly origin: string;
  readonly createdAt: string;
  readonly beforeRows: readonly StagingPathDbRow[];
  readonly publicBefore: readonly StagingPathPublicListing[];
  readonly changes: readonly StagingPathChange[];
  readonly mutationSqlSha256: string;
  readonly rollbackSqlSha256: string;
}

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function git(...args: string[]): string {
  return run("git", args).trim();
}

function run(
  command: string,
  args: readonly string[],
  options: { readonly inherit?: boolean } = {},
): string {
  try {
    return execFileSync(command, [...args], {
      cwd: repo,
      env: process.env,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      stdio: options.inherit ? "inherit" : ["ignore", "pipe", "pipe"],
    }) as string;
  } catch (error) {
    const stdout =
      error && typeof error === "object" && "stdout" in error
        ? String((error as { stdout?: unknown }).stdout ?? "")
        : "";
    const stderr =
      error && typeof error === "object" && "stderr" in error
        ? String((error as { stderr?: unknown }).stderr ?? "")
        : "";
    process.stderr.write(`${stdout}${stderr}`);
    throw new Error(`${command} ${args.join(" ")} failed`);
  }
}

function privateWrite(path: string, contents: string): void {
  writeFileSync(path, contents, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
  if ((lstatSync(path).mode & 0o077) !== 0) {
    throw new Error(`${path} was not created with mode 0600`);
  }
}

function sourceManifestSha256(): string {
  const projection = [...OFFICIAL_SOURCES]
    .map((source) => ({
      id: `${source.scope}/${source.slug}`,
      git: canonicalTcsGitUrl(source.git),
      path: source.path,
      ref: source.ref,
      releaseTag: source.releaseTag,
      availability: source.availability,
    }))
    .sort((left, right) => left.id.localeCompare(right.id));
  if (projection.some((source) => source.git === undefined)) {
    throw new Error("OFFICIAL_SOURCES contains a non-canonical Git URL");
  }
  return sha256(stableJson(projection));
}

export function assertStagingPathIdentity(
  realized: StagingPathRealizedConfig,
  configuredOrigin: string,
): string {
  const origin = realizedOrigin(configuredOrigin);
  if (
    realized.workerName !== STAGING_WORKER ||
    realized.databaseName !== STAGING_DATABASE ||
    realized.configOrigin !== STAGING_ORIGIN ||
    origin !== STAGING_ORIGIN ||
    !realized.routeHostnames.includes("store-staging.takosumi.com")
  ) {
    throw new Error(
      "realized config is not the exact takosumi-store-staging identity",
    );
  }
  return origin;
}

function stagingIdentity(): StagingIdentity {
  const configPath = resolve(requiredEnv(CONFIG_ENV));
  if (!existsSync(configPath)) throw new Error(`${CONFIG_ENV} does not exist`);
  const configSource = readFileSync(configPath, "utf8");
  const realized = parseRealizedConfig(configSource);
  const origin = assertStagingPathIdentity(realized, requiredEnv(ORIGIN_ENV));
  const listed = parseJson(
    run(WRANGLER, ["d1", "list", "--json", "--config", configPath]),
  );
  if (
    !Array.isArray(listed) ||
    !listed.some(
      (database) =>
        database &&
        typeof database === "object" &&
        (database as { uuid?: unknown }).uuid === realized.databaseId &&
        (database as { name?: unknown }).name === STAGING_DATABASE,
    )
  ) {
    throw new Error(
      "Wrangler does not expose the realized staging D1 identity",
    );
  }
  let stateRoot: string;
  try {
    stateRoot = assertPrivateStateDirectory(requiredEnv(STATE_ENV), repo);
  } catch (error) {
    throw new Error(
      `${STATE_ENV}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const dirty = git("status", "--porcelain");
  if (dirty)
    throw new Error("staging path operation refuses a dirty source tree");
  return {
    configPath,
    configSha256: sha256(configSource),
    databaseId: realized.databaseId,
    origin,
    stateRoot,
    sourceCommit: git("rev-parse", "HEAD"),
    sourceManifestSha256: sourceManifestSha256(),
  };
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error("Wrangler did not return strict JSON");
  }
}

function readQueryRows(raw: string): StagingPathDbRow[] {
  const body = parseJson(raw);
  if (!Array.isArray(body) || body.length !== 1) {
    throw new Error("D1 readback returned an unexpected result envelope");
  }
  const result = body[0];
  if (
    !result ||
    typeof result !== "object" ||
    (result as { success?: unknown }).success !== true ||
    !Array.isArray((result as { results?: unknown }).results)
  ) {
    throw new Error("D1 readback did not report one successful result");
  }
  return (result as { results: StagingPathDbRow[] }).results;
}

function readD1Rows(identity: StagingIdentity): StagingPathDbRow[] {
  return readQueryRows(
    run(WRANGLER, [
      "d1",
      "execute",
      STAGING_DATABASE,
      "--remote",
      "--config",
      identity.configPath,
      "--command",
      SQL_SELECT,
      "--json",
    ]),
  );
}

interface PublicListingEnvelope {
  readonly items?: unknown;
  readonly nextCursor?: unknown;
}

interface PublicServerInfo {
  readonly spec?: { readonly version?: unknown };
  readonly server?: { readonly baseUrl?: unknown };
  readonly listings?: { readonly count?: unknown };
}

async function readPublicListings(
  identity: StagingIdentity,
): Promise<StagingPathPublicListing[]> {
  const infoResponse = await fetch(`${identity.origin}/tcs/v2/server-info`, {
    headers: { accept: "application/json", "accept-encoding": "identity" },
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (infoResponse.status !== 200) {
    throw new Error(
      `staging v2 server-info read returned HTTP ${infoResponse.status}`,
    );
  }
  const info = (await infoResponse.json()) as PublicServerInfo;
  if (
    info.spec?.version !== "2.0" ||
    info.server?.baseUrl !== identity.origin ||
    info.listings?.count !== 45
  ) {
    throw new Error(
      "staging v2 server-info identity or visible listing total is unexpected",
    );
  }
  const url = `${identity.origin}/tcs/v2/listings?sort=recommended&limit=100`;
  const response = await fetch(url, {
    headers: { accept: "application/json", "accept-encoding": "identity" },
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status !== 200) {
    throw new Error(`staging v2 listing read returned HTTP ${response.status}`);
  }
  const body = (await response.json()) as PublicListingEnvelope;
  if (
    !Array.isArray(body.items) ||
    body.items.length !== 45 ||
    body.nextCursor !== undefined
  ) {
    throw new Error(
      "staging v2 listing projection is not exactly 45 visible rows",
    );
  }
  return body.items.map((raw) => {
    if (!raw || typeof raw !== "object") {
      throw new Error("staging v2 projection contains a non-object listing");
    }
    const listing = raw as {
      id?: unknown;
      source?: { git?: unknown; path?: unknown };
    };
    if (
      typeof listing.id !== "string" ||
      typeof listing.source?.git !== "string" ||
      (listing.source.path !== undefined &&
        typeof listing.source.path !== "string")
    ) {
      throw new Error("staging v2 projection contains an invalid source tuple");
    }
    return {
      id: listing.id,
      git: listing.source.git,
      path: listing.source.path ?? ".",
    };
  });
}

function makePlanCore(input: {
  readonly identity: StagingIdentity;
  readonly beforeRows: readonly StagingPathDbRow[];
  readonly publicBefore: readonly StagingPathPublicListing[];
  readonly changes: readonly StagingPathChange[];
  readonly mutationSql: string;
  readonly rollbackSql: string;
}): Omit<StagingPathPlan, "planSha256"> {
  return {
    kind: PLAN_KIND,
    sourceCommit: input.identity.sourceCommit,
    sourceManifestSha256: input.identity.sourceManifestSha256,
    configSha256: input.identity.configSha256,
    databaseId: input.identity.databaseId,
    origin: input.identity.origin,
    createdAt: new Date().toISOString(),
    beforeRows: [...input.beforeRows].sort((a, b) =>
      String(a.id).localeCompare(String(b.id)),
    ),
    publicBefore: [...input.publicBefore].sort((a, b) =>
      a.id.localeCompare(b.id),
    ),
    changes: [...input.changes].sort((a, b) => a.id.localeCompare(b.id)),
    mutationSqlSha256: sha256(input.mutationSql),
    rollbackSqlSha256: sha256(input.rollbackSql),
  };
}

function planDigest(plan: Omit<StagingPathPlan, "planSha256">): string {
  return sha256(stableJson(plan));
}

function operationDir(identity: StagingIdentity, digest: string): string {
  return join(identity.stateRoot, `${SURFACE}-${digest}`);
}

function writePlan(
  identity: StagingIdentity,
  plan: StagingPathPlan,
  sql: { readonly mutation: string; readonly rollback: string },
): string {
  const directory = operationDir(identity, plan.planSha256);
  if (existsSync(directory)) {
    const stat = lstatSync(directory);
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      (stat.mode & 0o077) !== 0
    ) {
      throw new Error(
        "existing staging path plan directory is not private and physical",
      );
    }
    const planPath = join(directory, "plan.json");
    const planStat = lstatSync(planPath);
    if (
      !planStat.isFile() ||
      planStat.isSymbolicLink() ||
      (planStat.mode & 0o077) !== 0
    ) {
      throw new Error(
        "existing staging path plan is not a private regular file",
      );
    }
    const existing = readFileSync(planPath, "utf8");
    if (existing !== `${JSON.stringify(plan, null, 2)}\n`) {
      throw new Error("existing staging path plan does not match its digest");
    }
    return directory;
  }
  mkdirSync(directory, { mode: 0o700 });
  chmodSync(directory, 0o700);
  privateWrite(
    join(directory, "before.json"),
    `${JSON.stringify(
      { rows: plan.beforeRows, public: plan.publicBefore },
      null,
      2,
    )}\n`,
  );
  privateWrite(join(directory, "mutation.sql"), `${sql.mutation}\n`);
  privateWrite(join(directory, "rollback.sql"), `${sql.rollback}\n`);
  privateWrite(
    join(directory, "plan.json"),
    `${JSON.stringify(plan, null, 2)}\n`,
  );
  return directory;
}

function readSavedPlan(
  identity: StagingIdentity,
  digest: string,
): {
  readonly plan: StagingPathPlan;
  readonly directory: string;
} {
  if (!/^[a-f0-9]{64}$/u.test(digest)) {
    throw new Error("plan SHA-256 must be 64 lowercase hex characters");
  }
  const directory = operationDir(identity, digest);
  const directoryStat = lstatSync(directory);
  if (
    !directoryStat.isDirectory() ||
    directoryStat.isSymbolicLink() ||
    (directoryStat.mode & 0o077) !== 0
  ) {
    throw new Error(
      "saved staging path plan directory is not private and physical",
    );
  }
  const path = join(directory, "plan.json");
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0) {
    throw new Error("saved staging plan is not a private regular file");
  }
  const value = parseJson(readFileSync(path, "utf8"));
  if (!value || typeof value !== "object") {
    throw new Error("saved staging plan is invalid");
  }
  const plan = value as StagingPathPlan;
  const { planSha256: observedDigest, ...core } = plan;
  if (
    plan.kind !== PLAN_KIND ||
    observedDigest !== digest ||
    planDigest(core) !== digest
  ) {
    throw new Error("saved staging plan digest verification failed");
  }
  return { plan, directory };
}

function assertPlanEnvironment(
  identity: StagingIdentity,
  plan: StagingPathPlan,
  options: { readonly checkSource?: boolean } = {},
): void {
  if (
    identity.configSha256 !== plan.configSha256 ||
    identity.databaseId !== plan.databaseId ||
    identity.origin !== plan.origin
  ) {
    throw new Error(
      "staging path plan config or database identity has changed",
    );
  }
  if (
    options.checkSource !== false &&
    (identity.sourceCommit !== plan.sourceCommit ||
      identity.sourceManifestSha256 !== plan.sourceManifestSha256)
  ) {
    throw new Error(
      "staging path plan source manifest has changed; create a new plan",
    );
  }
}

function assertSourceStillMatchesPlan(plan: StagingPathPlan): void {
  if (
    git("rev-parse", "HEAD") !== plan.sourceCommit ||
    git("status", "--porcelain") ||
    sourceManifestSha256() !== plan.sourceManifestSha256
  ) {
    throw new Error(
      "Store source changed during pre-apply checks; create a new plan",
    );
  }
}

function assertSnapshotMatches(
  rows: readonly StagingPathDbRow[],
  publicListings: readonly StagingPathPublicListing[],
  expectedRows: readonly StagingPathDbRow[],
  expectedPublic: readonly StagingPathPublicListing[],
): void {
  const canonicalRows = (values: readonly StagingPathDbRow[]) =>
    [...values].sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const canonicalPublic = (values: readonly StagingPathPublicListing[]) =>
    [...values].sort((a, b) => a.id.localeCompare(b.id));
  if (
    stableJson(canonicalRows(rows)) !==
      stableJson(canonicalRows(expectedRows)) ||
    stableJson(canonicalPublic(publicListings)) !==
      stableJson(canonicalPublic(expectedPublic))
  ) {
    throw new Error(
      "staging D1 or public listing snapshot changed since the reviewed plan",
    );
  }
}

function expectedPublicAfter(
  plan: StagingPathPlan,
): StagingPathPublicListing[] {
  const targetPaths = new Map(
    plan.changes.map((change) => [change.id, change.toPath] as const),
  );
  return plan.publicBefore
    .map((listing) => ({
      ...listing,
      path: targetPaths.get(listing.id) ?? listing.path,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

function validateStoredPlanChanges(plan: StagingPathPlan): void {
  if (plan.changes.length !== 44) {
    throw new Error("saved plan does not contain exactly 44 path changes");
  }
  if (new Set(plan.changes.map((change) => change.id)).size !== 44) {
    throw new Error("saved plan contains duplicate path changes");
  }
  if (
    plan.changes.some(
      (change) =>
        change.status !== "visible" ||
        change.publisherHandle !== "tako" ||
        (change.publisherId !== null &&
          typeof change.publisherId !== "string") ||
        change.fromPath !== "deploy/takoform-edge-v1" ||
        change.toPath !== "deploy/takoform-edge-v2",
    )
  ) {
    throw new Error("saved plan contains an untrusted staging path change");
  }
}

function assertPrivateSqlDigest(path: string, expectedDigest: string): void {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0) {
    throw new Error(`${path} is not a private regular SQL file`);
  }
  const contents = readFileSync(path, "utf8").replace(/\n$/u, "");
  if (sha256(contents) !== expectedDigest) {
    throw new Error(`${path} digest does not match the reviewed plan`);
  }
}

function runD1File(identity: StagingIdentity, path: string): void {
  run(WRANGLER, [
    "d1",
    "execute",
    STAGING_DATABASE,
    "--remote",
    "--config",
    identity.configPath,
    "--file",
    path,
    "--yes",
    "--json",
  ]);
}

async function createPlan(identity: StagingIdentity): Promise<void> {
  const beforeRows = readD1Rows(identity);
  const publicBefore = await readPublicListings(identity);
  const changes = buildStagingPathChanges({
    sources: OFFICIAL_SOURCES,
    dbRows: beforeRows,
    publicListings: publicBefore,
  });
  const mutationSql = buildStagingPathCasSql(changes, "forward");
  const rollbackSql = buildStagingPathCasSql(changes, "rollback");
  const core = makePlanCore({
    identity,
    beforeRows,
    publicBefore,
    changes,
    mutationSql,
    rollbackSql,
  });
  const plan: StagingPathPlan = {
    ...core,
    planSha256: planDigest(core),
  };
  const directory = writePlan(identity, plan, {
    mutation: mutationSql,
    rollback: rollbackSql,
  });
  process.stdout.write(
    `${JSON.stringify(
      {
        kind: PLAN_KIND,
        action: "plan",
        planSha256: plan.planSha256,
        sourceCommit: plan.sourceCommit,
        sourceManifestSha256: plan.sourceManifestSha256,
        visibleBefore: publicBefore.length,
        d1RowsBefore: beforeRows.length,
        pathChanges: changes.length,
        preserved: ["tako/edge-starter", "tako/takos-computer"],
        privatePlan: join(directory, "plan.json"),
        privateRollback: join(directory, "rollback.sql"),
      },
      null,
      2,
    )}\n`,
  );
}

async function applyPlan(
  identity: StagingIdentity,
  digest: string,
): Promise<void> {
  const { plan, directory } = readSavedPlan(identity, digest);
  assertPlanEnvironment(identity, plan);
  validateStoredPlanChanges(plan);
  if (
    existsSync(join(directory, "attempted.json")) ||
    existsSync(join(directory, "applied.json"))
  ) {
    throw new Error("this staging path plan already has a mutation attempt");
  }
  run("bun", ["run", "check"], { inherit: true });
  assertSourceStillMatchesPlan(plan);
  if (sha256(readFileSync(identity.configPath, "utf8")) !== plan.configSha256) {
    throw new Error("realized staging config changed during pre-apply checks");
  }
  const currentRows = readD1Rows(identity);
  const currentPublic = await readPublicListings(identity);
  assertSnapshotMatches(
    currentRows,
    currentPublic,
    plan.beforeRows,
    plan.publicBefore,
  );
  const mutationSql = buildStagingPathCasSql(plan.changes, "forward");
  if (sha256(mutationSql) !== plan.mutationSqlSha256) {
    throw new Error("derived mutation SQL does not match the reviewed plan");
  }
  const mutationPath = join(directory, "mutation.sql");
  assertPrivateSqlDigest(mutationPath, plan.mutationSqlSha256);
  privateWrite(
    join(directory, "attempted.json"),
    `${JSON.stringify(
      {
        kind: "takosumi.store.staging-path-upgrade-attempt/v1",
        planSha256: digest,
        attemptedAt: new Date().toISOString(),
      },
      null,
      2,
    )}\n`,
  );
  let commandError: string | undefined;
  try {
    runD1File(identity, mutationPath);
  } catch (error) {
    commandError = error instanceof Error ? error.message : String(error);
  }

  const afterRows = readD1Rows(identity);
  const afterPublic = await readPublicListings(identity);
  const expectedAfterRows = applyStagingPathChangesToSnapshot(
    plan.beforeRows,
    plan.changes,
    "after",
  );
  const afterReadbackPath = join(directory, "observed-after.json");
  privateWrite(
    afterReadbackPath,
    `${JSON.stringify(
      {
        d1Rows: afterRows,
        publicListings: afterPublic,
        commandDiagnostic: commandError,
      },
      null,
      2,
    )}\n`,
  );
  try {
    assertSnapshotMatches(
      afterRows,
      afterPublic,
      expectedAfterRows,
      expectedPublicAfter(plan),
    );
  } catch (error) {
    throw new Error(
      `staging mutation readback is indeterminate; inspect ${afterReadbackPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  privateWrite(
    join(directory, "applied.json"),
    `${JSON.stringify(
      {
        kind: "takosumi.store.staging-path-upgrade-readback/v1",
        planSha256: digest,
        readAt: new Date().toISOString(),
        d1Rows: afterRows,
        publicListings: afterPublic,
      },
      null,
      2,
    )}\n`,
  );
  process.stdout.write(
    `${JSON.stringify(
      {
        kind: "takos.deploy-result@v1",
        surface: SURFACE,
        action: "APPLIED_STAGING_PATHS",
        planSha256: digest,
        pathChanges: plan.changes.length,
        visibleReadback: afterPublic.length,
        d1RowsReadback: afterRows.length,
        privateBefore: join(directory, "before.json"),
        privateAfter: join(directory, "applied.json"),
        privateRollback: join(directory, "rollback.sql"),
        commandDiagnostic: commandError,
      },
      null,
      2,
    )}\n`,
  );
}

async function rollbackPlan(
  identity: StagingIdentity,
  digest: string,
): Promise<void> {
  const { plan, directory } = readSavedPlan(identity, digest);
  assertPlanEnvironment(identity, plan, { checkSource: false });
  validateStoredPlanChanges(plan);
  if (!existsSync(join(directory, "attempted.json"))) {
    throw new Error("rollback requires a recorded apply attempt for this plan");
  }
  if (existsSync(join(directory, "rolled-back.json"))) {
    throw new Error("this staging path plan was already rolled back");
  }
  const expectedAfterRows = applyStagingPathChangesToSnapshot(
    plan.beforeRows,
    plan.changes,
    "after",
  );
  const currentRows = readD1Rows(identity);
  const currentPublic = await readPublicListings(identity);
  assertSnapshotMatches(
    currentRows,
    currentPublic,
    expectedAfterRows,
    expectedPublicAfter(plan),
  );
  const rollbackSql = buildStagingPathCasSql(plan.changes, "rollback");
  if (sha256(rollbackSql) !== plan.rollbackSqlSha256) {
    throw new Error("derived rollback SQL does not match the reviewed plan");
  }
  const rollbackPath = join(directory, "rollback.sql");
  assertPrivateSqlDigest(rollbackPath, plan.rollbackSqlSha256);
  let commandError: string | undefined;
  try {
    runD1File(identity, rollbackPath);
  } catch (error) {
    commandError = error instanceof Error ? error.message : String(error);
  }
  const restoredRows = readD1Rows(identity);
  const restoredPublic = await readPublicListings(identity);
  const rollbackReadbackPath = join(directory, "observed-rollback.json");
  privateWrite(
    rollbackReadbackPath,
    `${JSON.stringify({ d1Rows: restoredRows, publicListings: restoredPublic }, null, 2)}\n`,
  );
  try {
    assertSnapshotMatches(
      restoredRows,
      restoredPublic,
      plan.beforeRows,
      plan.publicBefore,
    );
  } catch (error) {
    throw new Error(
      `staging rollback readback is indeterminate; inspect ${rollbackReadbackPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  privateWrite(
    join(directory, "rolled-back.json"),
    `${JSON.stringify(
      {
        kind: "takosumi.store.staging-path-upgrade-rollback/v1",
        planSha256: digest,
        readAt: new Date().toISOString(),
        d1Rows: restoredRows,
        publicListings: restoredPublic,
      },
      null,
      2,
    )}\n`,
  );
  process.stdout.write(
    `${JSON.stringify(
      {
        kind: "takos.deploy-result@v1",
        surface: SURFACE,
        action: "ROLLED_BACK_STAGING_PATHS",
        planSha256: digest,
        restoredPaths: plan.changes.length,
        visibleReadback: restoredPublic.length,
        d1RowsReadback: restoredRows.length,
        privateReadback: join(directory, "rolled-back.json"),
        commandDiagnostic: commandError,
      },
      null,
      2,
    )}\n`,
  );
}

export function parseStagingPathArgs(args: readonly string[]): {
  readonly action: "plan" | "apply" | "rollback";
  readonly planSha256?: string;
} {
  let action: "plan" | "apply" | "rollback" = "plan";
  let planSha256: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--plan") {
      if (action !== "plan")
        throw new Error("--plan cannot be combined with another action");
    } else if (arg === "--apply" || arg === "--rollback") {
      if (action !== "plan") throw new Error("choose one staging path action");
      action = arg === "--apply" ? "apply" : "rollback";
    } else if (arg === "--plan-sha256") {
      if (planSha256 !== undefined) {
        throw new Error("--plan-sha256 may be supplied only once");
      }
      const value = args[++index];
      if (!value || !PLAN_HASH.test(value)) {
        throw new Error(
          "--plan-sha256 requires a 64-character lowercase SHA-256",
        );
      }
      planSha256 = value;
    } else {
      throw new Error(`unknown staging path argument ${arg}`);
    }
  }
  if (action !== "plan" && !planSha256) {
    throw new Error(`${action} requires --plan-sha256 <reviewed-plan-digest>`);
  }
  if (action === "plan" && planSha256) {
    throw new Error("--plan-sha256 is only valid with --apply or --rollback");
  }
  return { action, ...(planSha256 ? { planSha256 } : {}) };
}

async function main(): Promise<void> {
  const { action, planSha256: digest } = parseStagingPathArgs(
    process.argv.slice(2),
  );
  const identity = stagingIdentity();
  if (action === "plan") {
    await createPlan(identity);
    return;
  }
  if (!digest) throw new Error("reviewed plan digest is missing");
  if (action === "apply") await applyPlan(identity, digest);
  else await rollbackPlan(identity, digest);
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    process.stderr.write(
      `staging path operation blocked: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}
