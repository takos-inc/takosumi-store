/**
 * Publishes the Store Worker behind a maintenance Worker, then moves its
 * public hostnames and cron in separate steps.
 *
 * Wrangler is given no route or cron. Without a terminal it would take a
 * hostname from any other Worker and replace conflicting DNS records.
 * Every step is a read-only plan until its printed confirmation is passed.
 */
import { isDeepStrictEqual } from "node:util";

type Json = Record<string, unknown>;
const API = "https://api.cloudflare.com/client/v4";
const VERSION = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
/** How long a read may lag behind an accepted write. Writes never repeat. */
const READBACK_MS = 2 * 60_000;
/** Cloudflare documents up to 15 minutes for a cron change to take effect. */
const CRON_MS = 15 * 60_000;

const record = (value: unknown): value is Json =>
  !!value && typeof value === "object" && !Array.isArray(value);
const rows = (value: unknown): Json[] =>
  Array.isArray(value) ? value.filter(record) : [];
const refuse = (message: string): never => {
  throw new Error(`refused before any change: ${message}`);
};

export interface StoreTarget {
  readonly worker: string;
  readonly maintenance: string;
  readonly origin: string;
  readonly databaseId: string;
  readonly hostnames: readonly string[];
  readonly crons: readonly string[];
}

/** What the realized operator config makes public. */
export function storeTarget(config: Json, maintenance: string): StoreTarget {
  const worker = String(config.name);
  if (!/^[a-z][a-z0-9-]{1,62}$/u.test(maintenance) || maintenance === worker)
    refuse("the maintenance Worker must be another Worker");
  const routes = rows(config.routes);
  if (
    config.route !== undefined ||
    routes.length === 0 ||
    !Array.isArray(config.routes) ||
    routes.length !== config.routes.length ||
    routes.some(
      (row) =>
        row.custom_domain !== true ||
        !/^[a-z0-9.-]+$/u.test(String(row.pattern)),
    )
  )
    refuse("every route in the realized config must be a custom domain");
  const triggers = record(config.triggers) ? config.triggers : {};
  const crons = Array.isArray(triggers.crons) ? triggers.crons.map(String) : [];
  const db = rows(config.d1_databases).find((row) => row.binding === "DB");
  const vars = record(config.vars) ? config.vars : {};
  return {
    worker,
    maintenance,
    origin: new URL(String(vars.APP_URL)).origin,
    databaseId: String(db?.database_id),
    hostnames: routes.map((row) => String(row.pattern)).sort(),
    crons: [...crons].sort(),
  };
}

/** The same config with nothing public. Wrangler turns workers.dev on when a config has no route, so it is switched off here. */
export function hiddenStoreConfig(
  config: Json,
  main: string,
  assetsDirectory: string,
): Json {
  const {
    route: _route,
    routes: _routes,
    triggers: _triggers,
    ...rest
  } = structuredClone(config);
  return {
    ...rest,
    main,
    workers_dev: false,
    preview_urls: false,
    ...(record(rest.assets)
      ? { assets: { ...rest.assets, directory: assetsDirectory } }
      : {}),
  };
}

export interface StoreDependencies {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly fetchFn: (input: string, init: RequestInit) => Promise<Response>;
  readonly now: () => number;
  readonly sleep: (milliseconds: number) => Promise<void>;
  readonly stdout: (text: string) => void;
  /** Runs the owner gate and builds the bundle. Called only when confirmed. */
  readonly prepare: () => Promise<Json>;
  /** Uploads the hidden config and returns the exact Version Wrangler printed. */
  readonly upload: () => Promise<string>;
  /** Reads the public service; throws until it is healthy. */
  readonly probe: () => Promise<unknown>;
}

async function settle<T>(
  deps: StoreDependencies,
  read: () => Promise<T>,
  settled: (value: T) => boolean,
  limit: (value: T) => number = () => READBACK_MS,
): Promise<T> {
  const start = deps.now();
  for (let wait = 1_000; ; wait = Math.min(wait * 2, 15_000)) {
    try {
      const value = await read();
      if (settled(value) || deps.now() - start >= limit(value)) return value;
    } catch (error) {
      if (deps.now() - start >= READBACK_MS) throw error;
    }
    await deps.sleep(wait);
  }
}

function provider(deps: StoreDependencies) {
  const account = deps.env.CLOUDFLARE_ACCOUNT_ID ?? "";
  const token = deps.env.CLOUDFLARE_API_TOKEN;
  if (!token || !/^[a-f0-9]{32}$/u.test(account))
    refuse("CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are required");
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await deps.fetchFn(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
    const value: unknown = await response.json().catch(() => null);
    if (!response.ok || !record(value) || value.success !== true) {
      const detail = rows(record(value) ? value.errors : [])
        .map((row) => `${row.code} ${row.message}`)
        .join("; ");
      throw new Error(
        `Cloudflare ${method} failed with HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
      );
    }
    return value.result;
  };
  const scripts = `/accounts/${account}/workers/scripts`;
  const domains = async () => {
    const value = await call("GET", `/accounts/${account}/workers/domains`);
    if (!Array.isArray(value)) throw new Error("custom domains are unreadable");
    return rows(value);
  };
  return {
    domains,
    async exists(worker: string) {
      return rows(await call("GET", scripts)).some((row) => row.id === worker);
    },
    async crons(worker: string) {
      const value = await call("GET", `${scripts}/${worker}/schedules`);
      if (!record(value) || !Array.isArray(value.schedules))
        throw new Error("the cron is unreadable");
      return rows(value.schedules)
        .map((row) => String(row.cron))
        .sort();
    },
    setCrons: (worker: string, crons: readonly string[]) =>
      call(
        "PUT",
        `${scripts}/${worker}/schedules`,
        crons.map((cron) => ({ cron })),
      ),
    subdomain: (worker: string) =>
      call("GET", `${scripts}/${worker}/subdomain`),
    async served(worker: string) {
      const list = await call("GET", `${scripts}/${worker}/deployments`);
      const latest = record(list) ? rows(list.deployments)[0] : undefined;
      const versions = rows(latest?.versions);
      const id = String(versions[0]?.version_id);
      if (
        versions.length !== 1 ||
        versions[0]?.percentage !== 100 ||
        !VERSION.test(id)
      )
        throw new Error(
          `${worker} is not served by one Version at 100 percent`,
        );
      const version = await call("GET", `${scripts}/${worker}/versions/${id}`);
      const resources =
        record(version) && record(version.resources) ? version.resources : {};
      return { id, bindings: rows(resources.bindings) };
    },
    /** The two requests Wrangler uses, allowed only for exactly these moves. */
    async moveDomains(worker: string, hostnames: readonly string[]) {
      const origins = (await domains())
        .filter(
          (row) =>
            row.service === worker || hostnames.includes(String(row.hostname)),
        )
        .map((row) => ({
          hostname: row.hostname,
          zone_id: row.zone_id,
          enabled: row.enabled ?? true,
          previews_enabled: row.previews_enabled ?? false,
        }));
      const path = `${scripts}/${worker}/domains`;
      const changes = await call(
        "POST",
        `${path}/changeset?replace_state=true`,
        origins,
      );
      const updated = rows(record(changes) ? changes.updated : []);
      const moved = updated
        .filter((row) => row.modified)
        .map((row) => String(row.hostname))
        .sort();
      if (
        !record(changes) ||
        ![changes.added, changes.removed, changes.conflicting].every(
          (list) => Array.isArray(list) && list.length === 0,
        ) ||
        !Array.isArray(changes.updated) ||
        updated.length !== changes.updated.length ||
        !isDeepStrictEqual(moved, [...hostnames].sort()) ||
        updated.some(
          (row) =>
            !row.modified &&
            (hostnames.includes(String(row.hostname)) ||
              !origins.some((origin) => origin.hostname === row.hostname)),
        )
      )
        throw new Error("the domain changeset contains other changes");
      await call("PUT", `${path}/records`, {
        override_scope: true,
        override_existing_origin: true,
        override_existing_dns_record: false,
        origins,
      });
    },
  };
}
type Provider = ReturnType<typeof provider>;

async function readPublic(api: Provider, target: StoreTarget) {
  const domains = await api.domains();
  return {
    hostnames: target.hostnames.map((hostname) => {
      const found = domains.filter((row) => row.hostname === hostname);
      return {
        hostname,
        worker: found.length === 1 ? String(found[0]?.service) : "missing",
      };
    }),
    // A hostname on this Worker that the config does not name.
    extra: domains
      .filter(
        (row) =>
          row.service === target.worker &&
          !target.hostnames.includes(String(row.hostname)),
      )
      .map((row) => String(row.hostname)),
    crons: await api.crons(target.worker),
  };
}
type Public = Awaited<ReturnType<typeof readPublic>>;

/** "closed", "open", or null when it is neither. */
function exposureOf(state: Public, target: StoreTarget) {
  const all = (worker: string) =>
    state.extra.length === 0 &&
    state.hostnames.every((row) => row.worker === worker);
  if (all(target.maintenance) && state.crons.length === 0) return "closed";
  if (all(target.worker) && isDeepStrictEqual(state.crons, target.crons))
    return "open";
  return null;
}

export type StoreAction = "apply" | "open" | "close";

export function parseStoreAction(argv: readonly string[]): {
  action: StoreAction;
  confirm?: string;
  version?: string;
} | null {
  const [action, ...rest] = argv;
  if (action !== "apply" && action !== "open" && action !== "close")
    return null;
  const values = new Map<string, string>();
  for (let index = 0; index < rest.length; index += 2) {
    const name = String(rest[index]);
    const value = rest[index + 1];
    if (
      !(name === "--confirm" || (name === "--version" && action === "open")) ||
      !value ||
      value.startsWith("-") ||
      values.has(name)
    )
      return null;
    values.set(name, value);
  }
  const version = values.get("--version");
  if (action === "open" && !VERSION.test(version ?? "")) return null;
  const confirm = values.get("--confirm");
  return {
    action,
    ...(confirm ? { confirm } : {}),
    ...(version ? { version } : {}),
  };
}

/** Publishes code and leaves the public hostnames and cron as they are. */
export async function applyStore(
  target: StoreTarget,
  identity: string,
  confirm: string | undefined,
  deps: StoreDependencies,
): Promise<void> {
  const api = provider(deps);
  const inspect = async () => {
    const state = await readPublic(api, target);
    const exposure = exposureOf(state, target);
    if (!exposure)
      refuse(
        `the public state is neither open nor closed; run close first: ${JSON.stringify(state)}`,
      );
    return { state, exposure, previous: (await api.served(target.worker)).id };
  };
  const before = await inspect();
  const confirmation = `takosumi-store-worker:apply:${target.worker}:${identity}`;
  const report = {
    kind: "takos.store-release@v1",
    action: "apply",
    worker: target.worker,
    exposure: before.exposure,
    previousVersion: before.previous,
    ...before.state,
    confirmation,
  };
  if (confirm === undefined) {
    deps.stdout(`${JSON.stringify({ ...report, mutation: false }, null, 2)}\n`);
    return;
  }
  if (confirm !== confirmation) refuse(`pass --confirm ${confirmation}`);
  const artifact = await deps.prepare();
  if (!isDeepStrictEqual(await inspect(), before))
    refuse("the target changed while the candidate was built; plan again");
  const version = await deps.upload();
  const differences = await settle(
    deps,
    async () => {
      const found: string[] = [];
      if ((await api.served(target.worker)).id !== version)
        found.push("served Version");
      if (!isDeepStrictEqual(await readPublic(api, target), before.state))
        found.push("hostnames or cron");
      const subdomain = await api.subdomain(target.worker);
      if (!record(subdomain) || subdomain.enabled !== false)
        found.push("workers.dev");
      return found;
    },
    (found) => found.length === 0,
  );
  if (differences.length)
    throw new Error(
      `published ${version}, but the readback differs: ${differences.join(", ")}. Read the target before any retry; the previous Version is ${before.previous}`,
    );
  // Behind maintenance only `open` can read the service.
  const health =
    before.exposure === "open"
      ? await settle(deps, deps.probe, () => true)
      : undefined;
  deps.stdout(
    `${JSON.stringify({ ...report, ...artifact, version, ...(health ? { health } : {}), mutation: true }, null, 2)}\n`,
  );
}

/** Moves every hostname and the cron, or returns them to maintenance. */
export async function exposeStore(
  action: "open" | "close",
  version: string | undefined,
  target: StoreTarget,
  confirm: string | undefined,
  deps: StoreDependencies,
): Promise<void> {
  const api = provider(deps);
  const opening = action === "open";
  const owner = opening ? target.worker : target.maintenance;
  const crons = opening ? target.crons : [];
  if (opening) {
    const served = await api.served(target.worker);
    if (served.id !== version) refuse(`${target.worker} serves ${served.id}`);
    const has = (type: string, name: string, key: string, value: string) =>
      served.bindings.some(
        (row) => row.type === type && row.name === name && row[key] === value,
      );
    if (!has("plain_text", "APP_URL", "text", target.origin))
      refuse("the served Version has another APP_URL");
    if (
      !has("d1", "DB", "id", target.databaseId) &&
      !has("d1", "DB", "database_id", target.databaseId)
    )
      refuse("the served Version uses another database");
  } else if (!(await api.exists(target.maintenance)))
    refuse(`${target.maintenance} does not exist`);
  const read = () => readPublic(api, target);
  const pending = (state: Public) => [
    ...state.hostnames
      .filter((row) => row.worker !== owner)
      .map((row) => row.hostname),
    ...(isDeepStrictEqual(state.crons, crons) ? [] : ["cron"]),
  ];
  const state = await read();
  const foreign = state.hostnames.filter(
    (row) => row.worker !== target.worker && row.worker !== target.maintenance,
  );
  if (opening && (foreign.length || state.extra.length))
    refuse(
      `these hostnames are not ours to move: ${[...foreign.map((row) => `${row.hostname} (${row.worker})`), ...state.extra].join(", ")}`,
    );
  const confirmation = `takosumi-store-worker:${action}:${target.worker}${opening ? `:${version}` : ""}`;
  const report = {
    kind: "takos.store-release@v1",
    action,
    worker: target.worker,
    ...state,
    changes: pending(state),
    confirmation,
  };
  if (confirm === undefined) {
    deps.stdout(`${JSON.stringify({ ...report, mutation: false }, null, 2)}\n`);
    return;
  }
  if (confirm !== confirmation) refuse(`pass --confirm ${confirmation}`);
  const failures = foreign.map(
    (row) => `${row.hostname}: belongs to ${row.worker}`,
  );
  if (!opening)
    for (const hostname of state.extra)
      failures.push(`${hostname}: public, but not in the realized config`);
  const written = new Set<string>();
  const write = async (names: string[], run: () => Promise<unknown>) => {
    try {
      await run();
      for (const name of names) written.add(name);
    } catch (error) {
      failures.push(
        `${names.join(", ")}: ${error instanceof Error ? error.message : "failed"}`,
      );
    }
  };
  const moves = state.hostnames
    .filter((row) => row.worker !== owner && !foreign.includes(row))
    .map((row) => row.hostname);
  const moveCron = async () => {
    if (pending(state).includes("cron"))
      await write(["cron"], () => api.setCrons(target.worker, crons));
  };
  // A failed opening stops. A failed closing still closes the rest.
  if (opening) await moveCron();
  if (moves.length && !(opening && failures.length))
    await write(moves, () => api.moveDomains(owner, moves));
  if (!opening) await moveCron();
  const waiting = (now: Public) =>
    pending(now).filter((name) => written.has(name));
  const left = pending(
    await settle(
      deps,
      read,
      (now) => waiting(now).length === 0,
      (now) =>
        isDeepStrictEqual(waiting(now), ["cron"]) ? CRON_MS : READBACK_MS,
    ),
  );
  if (failures.length || left.length)
    throw new Error(
      `partly changed. Remaining: ${left.join(", ") || "none"}. ${failures.join("; ")} Run the close plan, then close${opening ? "" : " again"}.`,
    );
  let health: unknown;
  if (opening)
    try {
      health = await settle(deps, deps.probe, () => true);
    } catch (error) {
      throw new Error(
        `the hostnames moved, but the Store is not healthy: ${error instanceof Error ? error.message : "failed"}. Run close.`,
      );
    }
  deps.stdout(
    `${JSON.stringify({ ...report, ...(health ? { health } : {}), ...(written.has("cron") ? { cronNote: "Cloudflare may take up to 15 minutes to apply a cron change" } : {}), mutation: true }, null, 2)}\n`,
  );
}
