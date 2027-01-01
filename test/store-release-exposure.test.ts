import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
  applyStore,
  exposeStore,
  hiddenStoreConfig,
  parseStoreAction,
  storeTarget,
  type StoreDependencies,
} from "../scripts/store-release-exposure.ts";
import {
  assertRehearsalStore,
  parseRehearsal,
} from "../scripts/store-release-rehearsal.ts";

type Json = Record<string, unknown>;
const host = "store-preview.takosumi.test";
const other = "other-preview.takosumi.test";
const uuid = (digit: string) =>
  `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`;
const config: Json = {
  name: "store-preview",
  main: "src/backend/index.ts",
  vars: { APP_URL: `https://${host}` },
  d1_databases: [{ binding: "DB", database_name: "d", database_id: "db-1" }],
  routes: [{ pattern: host, custom_domain: true }],
  triggers: { crons: ["17 * * * *"] },
  assets: { directory: "./dist", binding: "ASSETS" },
};
const target = storeTarget(config, "maintenance");

function fixture() {
  const domains: Json[] = [
    { hostname: host, service: "maintenance", zone_id: "z" },
    // Maintenance holds another hostname that the Store never moves.
    { hostname: other, service: "maintenance", zone_id: "z" },
  ];
  let crons: string[] = [];
  let version = uuid("1");
  let clock = 0;
  let lag = { domains: 0, cron: 0 };
  let stale: { until: number; domains: Json[] } | undefined;
  let staleCron: { until: number; crons: string[] } | undefined;
  let extraUpdated: Json[] = [];
  let unhealthyUntil = 0;
  let workersDev = false;
  const writes: string[] = [];
  const output: Json[] = [];
  const bindings: Json[] = [
    { type: "plain_text", name: "APP_URL", text: `https://${host}` },
    { type: "d1", name: "DB", id: "db-1" },
  ];
  const deps: StoreDependencies = {
    env: {
      CLOUDFLARE_API_TOKEN: "synthetic",
      CLOUDFLARE_ACCOUNT_ID: "b".repeat(32),
    },
    now: () => clock,
    sleep: async (milliseconds) => {
      clock += milliseconds;
    },
    stdout: (text) => void output.push(JSON.parse(text) as Json),
    prepare: async () => {
      writes.push("prepare");
      return { commit: "c" };
    },
    upload: async () => {
      writes.push("upload");
      version = uuid("2");
      return version;
    },
    probe: async () => {
      if (clock < unhealthyUntil) throw new Error("healthz responded 503");
      return { health: "ok" };
    },
    fetchFn: async (input, init) => {
      const path = new URL(input).pathname.replace(/^.*\/workers\//u, "");
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      const ok = (result: unknown) => Response.json({ success: true, result });
      const moved = /^scripts\/([^/]+)\/domains\/(changeset|records)$/u.exec(
        path,
      );
      if (moved) {
        const origins = (moved[2] === "changeset" ? body : body.origins) as {
          hostname: string;
        }[];
        const listed = domains.filter((row) =>
          origins.some((origin) => origin.hostname === row.hostname),
        );
        if (moved[2] === "changeset")
          return ok({
            added: [],
            conflicting: [],
            removed: domains.filter(
              (row) => row.service === moved[1] && !listed.includes(row),
            ),
            updated: [
              ...listed.map((row) => ({
                hostname: row.hostname,
                ...(row.service === moved[1] ? {} : { modified: true }),
              })),
              ...extraUpdated,
            ],
          });
        expect(body.override_existing_dns_record).toBe(false);
        writes.push(`domains ${moved[1]}`);
        stale = {
          until: clock + lag.domains,
          domains: structuredClone(domains),
        };
        for (const row of listed) row.service = moved[1];
        return ok({});
      }
      if (init.method === "PUT" && path.endsWith("/schedules")) {
        writes.push("cron");
        staleCron = { until: clock + lag.cron, crons };
        crons = (body as { cron: string }[]).map((row) => row.cron);
        return ok({});
      }
      if (init.method !== "GET") throw new Error(`unexpected ${init.method}`);
      if (path === "domains")
        return ok(stale && clock < stale.until ? stale.domains : domains);
      if (path === "scripts")
        return ok([{ id: "maintenance" }, { id: "store-preview" }]);
      if (path.endsWith("/schedules"))
        return ok({
          schedules: (staleCron && clock < staleCron.until
            ? staleCron.crons
            : crons
          ).map((cron) => ({ cron })),
        });
      if (path.endsWith("/subdomain")) return ok({ enabled: workersDev });
      if (path.endsWith("/deployments"))
        return ok({
          deployments: [
            { versions: [{ version_id: version, percentage: 100 }] },
          ],
        });
      if (path.includes("/versions/")) return ok({ resources: { bindings } });
      throw new Error(`unexpected read ${path}`);
    },
  };
  return {
    deps,
    domains,
    writes,
    last: () => output.at(-1) as Json,
    version: () => version,
    crons: () => crons,
    elapsed: () => clock,
    bindings,
    set: (values: {
      lag?: typeof lag;
      updated?: Json[];
      unhealthyUntil?: number;
      workersDev?: boolean;
    }) => {
      lag = values.lag ?? lag;
      extraUpdated = values.updated ?? extraUpdated;
      unhealthyUntil = values.unhealthyUntil ?? unhealthyUntil;
      workersDev = values.workersDev ?? workersDev;
    },
  };
}

describe("Store release", () => {
  test("the uploaded config carries no hostname, cron or workers.dev", () => {
    const hidden = hiddenStoreConfig(config, "/b/index.js", "/dist");
    expect(hidden).toMatchObject({
      name: "store-preview",
      main: "/b/index.js",
      workers_dev: false,
      preview_urls: false,
      assets: { directory: "/dist", binding: "ASSETS" },
    });
    for (const name of ["route", "routes", "triggers"])
      expect(hidden).not.toHaveProperty(name);
    expect(config).toHaveProperty("routes");
    // The entrypoint may not hand Wrangler the operator config to publish.
    const source = readFileSync(
      join(import.meta.dir, "../scripts/deploy.mjs"),
      "utf8",
    );
    const upload = source.slice(
      source.indexOf("function uploadWorkerCandidate"),
      source.indexOf("function storeDependencies"),
    );
    expect(upload).toContain("hiddenConfig,");
    expect(upload).not.toContain("configPath");
  });

  test("apply, open and close each plan first and change only their part", async () => {
    const f = fixture();
    await applyStore(target, "id", undefined, f.deps);
    expect(f.last()).toMatchObject({ mutation: false, exposure: "closed" });
    expect(f.writes).toEqual([]);
    await expect(applyStore(target, "id", "yes", f.deps)).rejects.toThrow(
      "pass --confirm",
    );
    expect(f.writes).toEqual([]);
    await applyStore(target, "id", String(f.last().confirmation), f.deps);
    expect(f.writes).toEqual(["prepare", "upload"]);
    expect(f.domains.every((row) => row.service === "maintenance")).toBe(true);

    const open = (confirm?: string) =>
      exposeStore("open", f.version(), target, confirm, f.deps);
    await open();
    expect(f.last()).toMatchObject({
      mutation: false,
      changes: [host, "cron"],
    });
    expect(f.writes).toHaveLength(2);
    await open(String(f.last().confirmation));
    expect(f.writes.slice(2)).toEqual(["cron", "domains store-preview"]);
    expect(f.last()).toMatchObject({
      mutation: true,
      health: { health: "ok" },
    });
    expect(f.domains.map((row) => row.service)).toEqual([
      "store-preview",
      "maintenance",
    ]);

    // An update of an open Store keeps it open and reads its health.
    await applyStore(target, "id", undefined, f.deps);
    await applyStore(target, "id", String(f.last().confirmation), f.deps);
    expect(f.last()).toMatchObject({ exposure: "open", health: {} });

    const close = (confirm?: string) =>
      exposeStore("close", undefined, target, confirm, f.deps);
    await close();
    await close(String(f.last().confirmation));
    expect(f.writes.slice(-2)).toEqual(["domains maintenance", "cron"]);
    expect(f.crons()).toEqual([]);
    expect(f.domains.every((row) => row.service === "maintenance")).toBe(true);
  });

  test("nothing is taken from another Worker and no other hostname changes", async () => {
    const f = fixture();
    const confirm = `takosumi-store-worker:open:store-preview:${f.version()}`;
    const open = () =>
      exposeStore("open", f.version(), target, confirm, f.deps);
    f.domains[0]!.service = "unrelated";
    await expect(open()).rejects.toThrow("not ours to move");
    await expect(applyStore(target, "id", undefined, f.deps)).rejects.toThrow(
      "neither open nor closed",
    );
    f.domains[0]!.service = "maintenance";
    await expect(
      exposeStore("open", uuid("9"), target, confirm, f.deps),
    ).rejects.toThrow("serves");
    const database = f.bindings[1]!;
    database.id = "db-2";
    await expect(open()).rejects.toThrow("another database");
    database.id = "db-1";
    expect(f.writes).toEqual([]);
    for (const row of [
      { hostname: other, modified: true },
      { hostname: "unknown.takosumi.test" },
    ]) {
      f.set({ updated: [row] });
      await expect(open()).rejects.toThrow("contains other changes");
    }
    expect(f.domains[0]!.service).toBe("maintenance");
  });

  test("slow reads and health are repeated for a bounded time, writes never", async () => {
    const minute = 60_000;
    const f = fixture();
    f.set({
      lag: { domains: minute, cron: 10 * minute },
      unhealthyUntil: 11 * minute,
    });
    const confirm = `takosumi-store-worker:open:store-preview:${f.version()}`;
    await exposeStore("open", f.version(), target, confirm, f.deps);
    expect(f.writes).toEqual(["cron", "domains store-preview"]);
    f.set({ lag: { domains: 60 * minute, cron: 0 } });
    const start = f.elapsed();
    await expect(
      exposeStore(
        "close",
        undefined,
        target,
        "takosumi-store-worker:close:store-preview",
        f.deps,
      ),
    ).rejects.toThrow(`Remaining: ${host}`);
    expect(f.elapsed() - start).toBeLessThan(4 * minute);
    expect(f.writes).toHaveLength(4);

    const sick = fixture();
    sick.set({ unhealthyUntil: Number.POSITIVE_INFINITY });
    await expect(
      exposeStore("open", sick.version(), target, confirm, sick.deps),
    ).rejects.toThrow("Run close");
    expect(sick.elapsed()).toBeLessThan(4 * minute);
  });

  test("only complete commands and custom domains are accepted", () => {
    for (const argv of [
      [],
      ["apply", "--version", uuid("1")],
      ["open"],
      ["open", "--version", "latest"],
      ["close", "--confirm"],
      ["close", "--confirm", "a", "--confirm", "a"],
    ])
      expect(parseStoreAction(argv)).toBeNull();
    expect(parseStoreAction(["open", "--version", uuid("1")])).toEqual({
      action: "open",
      version: uuid("1"),
    });
    for (const routes of [[], [{ pattern: `${host}/*`, zone_name: "x" }]])
      expect(() => storeTarget({ ...config, routes }, "maintenance")).toThrow(
        "custom domain",
      );
    expect(() => storeTarget(config, "store-preview")).toThrow("another");
  });

  test("a rehearsal refuses production and everything it was not given", () => {
    const flags = {
      "--config": "/operator/rehearsal.toml",
      "--hostname": "store-rehearsal.example.net",
      "--maintenance": "rehearsal-maintenance",
      "--database-id": "disposable",
      "--production-database-id": "production",
    };
    const safe: Json = {
      name: "rehearsal-store",
      vars: { APP_URL: "https://store-rehearsal.example.net" },
      d1_databases: [
        {
          binding: "DB",
          database_name: "rehearsal-store-db",
          database_id: "disposable",
        },
      ],
      r2_buckets: [{ binding: "ICONS", bucket_name: "rehearsal-icons" }],
      routes: [{ pattern: "store-rehearsal.example.net", custom_domain: true }],
    };
    expect(() => assertRehearsalStore(safe, flags)).not.toThrow();
    const official = { pattern: "store.takosumi.com", custom_domain: true };
    for (const change of [
      { name: "takosumi-store" },
      { name: "store-preview" },
      { routes: [official] },
      { routes: [...(safe.routes as Json[]), official] },
      { routes: [{ pattern: "rehearsal-x.example.net", custom_domain: true }] },
      { vars: { APP_URL: "https://store.takosumi.com" } },
      {
        r2_buckets: [{ binding: "ICONS", bucket_name: "takosumi-store-icons" }],
      },
      { services: [{ binding: "X", service: "takosumi-auth" }] },
      {
        d1_databases: [
          {
            binding: "DB",
            database_name: "rehearsal-store-db",
            database_id: "production",
          },
        ],
      },
      { env: { production: {} } },
    ])
      expect(() =>
        assertRehearsalStore({ ...safe, ...change }, flags),
      ).toThrow();
    expect(() =>
      assertRehearsalStore(safe, { ...flags, "--database-id": "production" }),
    ).toThrow("production database");
    expect(() =>
      assertRehearsalStore(safe, { ...flags, "--maintenance": "maintenance" }),
    ).toThrow("must start with");
    const argv = Object.entries(flags).flat();
    expect(parseRehearsal([...argv, "--", "apply"]).command).toEqual(["apply"]);
    for (const bad of [
      ["--", "apply"],
      [...argv.slice(2), "--", "apply"],
      [...argv, "--", "publish"],
      [...argv, "--other", "x", "--", "apply"],
    ])
      expect(() => parseRehearsal(bad)).toThrow("rehearsal refused");
  });
});
