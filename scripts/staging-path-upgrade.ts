import { canonicalTcsGitUrl } from "../spec/listing-source.ts";

export const STAGING_LEGACY_EDGE_PATH = "deploy/takoform-edge-v1";
export const STAGING_TARGET_EDGE_PATH = "deploy/takoform-edge-v2";
export const STAGING_EDGE_STARTER_ID = "tako/edge-starter";
export const STAGING_IN_DEVELOPMENT_ID = "tako/takos-computer";
export const STAGING_PATH_UPGRADE_VISIBLE_COUNT = 45;
export const STAGING_PATH_UPGRADE_CHANGE_COUNT = 44;

export interface StagingPathSource {
  readonly scope: string;
  readonly slug: string;
  readonly git: string;
  readonly path: string;
  readonly ref: string;
  readonly releaseTag: string;
  readonly availability: "visible" | "in_development";
}

export interface StagingPathPublicListing {
  readonly id: string;
  readonly git: string;
  readonly path: string;
}

export type StagingPathDbRow = Readonly<Record<string, unknown>> & {
  readonly id?: unknown;
  readonly scope?: unknown;
  readonly slug?: unknown;
  readonly git?: unknown;
  readonly git_identity?: unknown;
  readonly path?: unknown;
  readonly status?: unknown;
  readonly publisher_handle?: unknown;
};

export interface StagingPathChange {
  readonly id: string;
  readonly scope: string;
  readonly slug: string;
  readonly git: string;
  readonly gitIdentity: string;
  readonly publisherId: string | null;
  readonly status: "visible";
  readonly publisherHandle: "tako";
  readonly fromPath: typeof STAGING_LEGACY_EDGE_PATH;
  readonly toPath: typeof STAGING_TARGET_EDGE_PATH;
}

function requiredText(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`staging listing ${field} must be a non-empty string`);
  }
  return value;
}

function canonicalGit(value: unknown, field: string): string {
  const raw = requiredText(value, field);
  const canonical = canonicalTcsGitUrl(raw);
  if (!canonical) {
    throw new Error(
      `staging listing ${field} is not a canonical public Git URL`,
    );
  }
  return canonical;
}

function sourceId(source: StagingPathSource): string {
  return `${source.scope}/${source.slug}`;
}

function rowId(row: StagingPathDbRow): string {
  return requiredText(row.id, "id");
}

function assertUniqueById<T>(
  values: readonly T[],
  idOf: (value: T) => string,
  label: string,
): Map<string, T> {
  const byId = new Map<string, T>();
  for (const value of values) {
    const id = idOf(value);
    if (byId.has(id)) throw new Error(`${label} contains duplicate id ${id}`);
    byId.set(id, value);
  }
  return byId;
}

/** Validate the reviewed Store source manifest, full staging D1 snapshot, and public v2 projection. */
export function buildStagingPathChanges(input: {
  readonly sources: readonly StagingPathSource[];
  readonly dbRows: readonly StagingPathDbRow[];
  readonly publicListings: readonly StagingPathPublicListing[];
}): StagingPathChange[] {
  const allSources = assertUniqueById(
    input.sources,
    sourceId,
    "official source manifest",
  );
  const visibleSources = input.sources.filter(
    (source) => source.availability === "visible",
  );
  const inDevelopmentSources = input.sources.filter(
    (source) => source.availability === "in_development",
  );
  if (
    input.sources.length !== 46 ||
    visibleSources.length !== STAGING_PATH_UPGRADE_VISIBLE_COUNT ||
    inDevelopmentSources.length !== 1 ||
    !allSources.has(STAGING_EDGE_STARTER_ID) ||
    !allSources.has(STAGING_IN_DEVELOPMENT_ID)
  ) {
    throw new Error(
      "official source manifest is not the expected 45 visible + 1 in-development set",
    );
  }

  const rowsById = assertUniqueById(input.dbRows, rowId, "staging D1 snapshot");
  const publicById = assertUniqueById(
    input.publicListings,
    (listing) => listing.id,
    "staging public listing projection",
  );
  if (rowsById.size !== input.sources.length) {
    throw new Error(
      `staging D1 row count ${rowsById.size} does not match 46 official sources`,
    );
  }
  if (publicById.size !== STAGING_PATH_UPGRADE_VISIBLE_COUNT) {
    throw new Error(
      `staging public listing count ${publicById.size} does not match 45 visible official sources`,
    );
  }

  const changes: StagingPathChange[] = [];
  for (const source of input.sources) {
    const id = sourceId(source);
    const row = rowsById.get(id);
    if (!row) throw new Error(`staging D1 is missing official row ${id}`);
    if (
      requiredText(row.scope, `${id} scope`) !== source.scope ||
      requiredText(row.slug, `${id} slug`) !== source.slug
    ) {
      throw new Error(`staging D1 identity fields do not match ${id}`);
    }
    const manifestGit = canonicalGit(source.git, `${id} manifest git`);
    const rowGit = canonicalGit(row.git, `${id} D1 git`);
    const gitIdentity = canonicalGit(row.git_identity, `${id} D1 git_identity`);
    if (manifestGit !== rowGit || manifestGit !== gitIdentity) {
      throw new Error(`staging D1 URL identity does not match pinned ${id}`);
    }
    if (row.publisher_handle !== "tako") {
      throw new Error(`staging D1 owner is not the trusted owner for ${id}`);
    }
    const expectedStatus = source.availability;
    if (row.status !== expectedStatus) {
      throw new Error(
        `staging D1 status does not match the reviewed state for ${id}`,
      );
    }

    const path = requiredText(row.path, `${id} path`);
    if (source.availability === "in_development") {
      if (
        id !== STAGING_IN_DEVELOPMENT_ID ||
        path !== STAGING_LEGACY_EDGE_PATH
      ) {
        throw new Error(
          `in-development listing ${id} must remain at its observed legacy path`,
        );
      }
      continue;
    }

    const publicListing = publicById.get(id);
    if (!publicListing) {
      throw new Error(
        `staging public projection is missing visible listing ${id}`,
      );
    }
    const publicGit = canonicalGit(publicListing.git, `${id} public git`);
    const publicPath = publicListing.path || ".";
    if (publicGit !== manifestGit || publicPath !== path) {
      throw new Error(`staging public projection does not match D1 for ${id}`);
    }

    if (id === STAGING_EDGE_STARTER_ID) {
      if (source.path !== "examples/edge-starter" || path !== source.path) {
        throw new Error("Edge Starter path must remain unchanged");
      }
      continue;
    }

    if (source.path !== STAGING_TARGET_EDGE_PATH) {
      throw new Error(`pinned OFFICIAL_SOURCES target path drifted for ${id}`);
    }
    if (path !== STAGING_LEGACY_EDGE_PATH) {
      throw new Error(
        `visible listing ${id} is not at the exact legacy path required for this upgrade`,
      );
    }
    const publisherId =
      row.publisher_id === null
        ? null
        : requiredText(row.publisher_id, `${id} publisher_id`);
    changes.push({
      id,
      scope: source.scope,
      slug: source.slug,
      git: manifestGit,
      gitIdentity,
      publisherId,
      status: "visible",
      publisherHandle: "tako",
      fromPath: STAGING_LEGACY_EDGE_PATH,
      toPath: STAGING_TARGET_EDGE_PATH,
    });
  }

  for (const id of publicById.keys()) {
    const source = allSources.get(id);
    if (!source || source.availability !== "visible") {
      throw new Error(
        `staging public projection contains unreviewed listing ${id}`,
      );
    }
  }
  if (changes.length !== STAGING_PATH_UPGRADE_CHANGE_COUNT) {
    throw new Error(
      `staging path change count ${changes.length} does not match the reviewed 44-row upgrade`,
    );
  }
  return changes.sort((a, b) => a.id.localeCompare(b.id));
}

export function applyStagingPathChangesToSnapshot(
  rows: readonly StagingPathDbRow[],
  changes: readonly StagingPathChange[],
  target: "before" | "after",
): StagingPathDbRow[] {
  const byId = new Map(changes.map((change) => [change.id, change] as const));
  return rows
    .map((row) => {
      const change = byId.get(rowId(row));
      if (!change) return { ...row };
      const expectedPath =
        target === "before" ? change.fromPath : change.toPath;
      return { ...row, path: expectedPath };
    })
    .sort((a, b) => rowId(a).localeCompare(rowId(b)));
}

function sqlText(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/** One atomic D1 statement; the count guard makes all 44 CAS predicates succeed together. */
export function buildStagingPathCasSql(
  changes: readonly StagingPathChange[],
  direction: "forward" | "rollback",
): string {
  if (changes.length !== STAGING_PATH_UPGRADE_CHANGE_COUNT) {
    throw new Error("staging CAS requires exactly 44 reviewed path changes");
  }
  const from = direction === "forward" ? "fromPath" : "toPath";
  const to = direction === "forward" ? "toPath" : "fromPath";
  // Keep expression depth independent of the catalog size. D1 rejected
  // the expanded disjunction of all row predicates at its depth limit.
  const rows = changes.map(
    (change) =>
      "(" +
      [
        change.id,
        change.scope,
        change.slug,
        change.git,
        change.gitIdentity,
        change.publisherId,
        change.publisherHandle,
        change.status,
        change[from],
        change[to],
      ]
        .map((v) => (v === null ? "NULL" : sqlText(v)))
        .join(", ") +
      ")",
  );
  if (new Set(changes.map((item) => item.id)).size !== changes.length) {
    throw new Error("staging CAS requires distinct reviewed listing IDs");
  }
  return [
    "WITH reviewed(id, scope, slug, git, git_identity, publisher_id, publisher_handle, status, old_path, new_path) AS (VALUES",
    rows.join(",\n"),
    "), eligible AS MATERIALIZED (",
    "  SELECT r.id, r.new_path FROM reviewed r JOIN listings l ON l.id = r.id",
    "  WHERE l.scope IS r.scope AND l.slug IS r.slug AND l.git IS r.git",
    "    AND l.git_identity IS r.git_identity AND l.publisher_id IS r.publisher_id",
    "    AND l.publisher_handle IS r.publisher_handle AND l.status IS r.status AND l.path IS r.old_path",
    ")",
    "UPDATE listings",
    "SET path = (SELECT new_path FROM eligible WHERE eligible.id = listings.id)",
    "WHERE id IN (SELECT id FROM eligible)",
    `  AND (SELECT COUNT(*) FROM eligible) = ${changes.length};`,
  ].join("\n");
}

export function stableJson(value: unknown): string {
  const canonicalize = (entry: unknown): unknown => {
    if (Array.isArray(entry)) return entry.map(canonicalize);
    if (entry && typeof entry === "object") {
      return Object.fromEntries(
        Object.entries(entry)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([key, child]) => [key, canonicalize(child)]),
      );
    }
    return entry;
  };
  return JSON.stringify(canonicalize(value));
}
