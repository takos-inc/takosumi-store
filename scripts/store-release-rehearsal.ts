/**
 * Runs the official `takosumi-store-worker` command on disposable resources.
 *
 *   bun scripts/store-release-rehearsal.ts --config <absolute toml> \
 *     --hostname <host> --maintenance <worker> --database-id <id> \
 *     --production-database-id <id> -- apply|open|close|--dry-run ...
 *
 * Everything after `--` goes to the official command unchanged. This runner
 * only checks the target and supplies the fences that command asks for.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { sha256 } from "./deploy-runtime.mjs";
import { assertSelfHostTarget } from "./self-host-deploy.ts";
import { parseStoreAction } from "./store-release-exposure.ts";

type Json = Record<string, unknown>;
const FLAGS = [
  "--config",
  "--hostname",
  "--maintenance",
  "--database-id",
  "--production-database-id",
] as const;
type Flag = (typeof FLAGS)[number];
const PREFIX = "rehearsal-";
const refuse = (message: string): never => {
  throw new Error(`rehearsal refused: ${message}`);
};
const rows = (value: unknown): Json[] =>
  Array.isArray(value)
    ? value.filter(
        (row): row is Json =>
          !!row && typeof row === "object" && !Array.isArray(row),
      )
    : [];

/** Refuses every config that could reach anything but this rehearsal. */
export function assertRehearsalStore(
  config: Json,
  flags: Readonly<Record<Flag, string>>,
): void {
  assertSelfHostTarget(config);
  const host = flags["--hostname"];
  if (!/^(?:[a-z0-9-]+\.)+[a-z]{2,}$/u.test(host)) refuse("--hostname");
  if (!host.split(".")[0]?.includes("rehearsal"))
    refuse('the first label of --hostname must contain "rehearsal"');
  const routes = rows(config.routes);
  if (
    config.route !== undefined ||
    !Array.isArray(config.routes) ||
    config.routes.length !== 1 ||
    routes[0]?.pattern !== host ||
    routes[0]?.custom_domain !== true
  )
    refuse(`the config must have exactly the custom domain ${host}`);
  const vars = rows([config.vars])[0] ?? {};
  if (vars.APP_URL !== `https://${host}`)
    refuse(`APP_URL must be https://${host}`);
  if (config.env !== undefined) refuse("the config must not have environments");
  const databases = rows(config.d1_databases);
  const database = flags["--database-id"];
  if (database === flags["--production-database-id"])
    refuse("--database-id is the production database");
  if (databases.length !== 1 || databases[0]?.database_id !== database)
    refuse("the config must name exactly --database-id");
  const names = [
    config.name,
    flags["--maintenance"],
    ...databases.map((row) => row.database_name),
    ...rows(config.r2_buckets).map((row) => row.bucket_name),
    ...rows(config.services).map((row) => row.service),
  ];
  for (const name of names)
    if (!String(name).startsWith(PREFIX))
      refuse(`${name} must start with ${PREFIX}`);
  if (config.name === flags["--maintenance"])
    refuse("--maintenance must be another Worker");
}

/** Returns the checked flags and the arguments for the official command. */
export function parseRehearsal(argv: readonly string[]): {
  flags: Record<Flag, string>;
  command: string[];
} {
  const split = argv.indexOf("--");
  const values = new Map<string, string>();
  const given = split < 0 ? [] : argv.slice(0, split);
  for (let index = 0; index < given.length; index += 2) {
    const name = String(given[index]);
    const value = given[index + 1];
    if (
      !(FLAGS as readonly string[]).includes(name) ||
      values.has(name) ||
      !value
    )
      refuse(`unknown, repeated or empty ${name}`);
    values.set(name, String(value));
  }
  const missing = FLAGS.filter((name) => !values.has(name));
  if (missing.length) refuse(`${missing.join(", ")} required`);
  const command = argv.slice(split + 1);
  if (
    !parseStoreAction(command) &&
    !(command.length === 1 && command[0] === "--dry-run")
  )
    refuse("use apply, open, close or --dry-run after --");
  return {
    flags: Object.fromEntries(values) as Record<Flag, string>,
    command,
  };
}

function main(): number {
  const { flags, command } = parseRehearsal(process.argv.slice(2));
  const root = realpathSync(resolve(import.meta.dir, ".."));
  const path = flags["--config"];
  if (!isAbsolute(path) || !relative(root, path).startsWith(".."))
    refuse("--config must be an absolute path outside the repository");
  const source = readFileSync(path, "utf8");
  const config = Bun.TOML.parse(source) as Json;
  assertRehearsalStore(config, flags);
  const result = spawnSync(
    process.execPath,
    [resolve(root, "scripts/deploy.mjs"), "takosumi-store-worker", ...command],
    {
      cwd: root,
      stdio: "inherit",
      env: {
        ...process.env,
        TAKOSUMI_STORE_WRANGLER_CONFIG: path,
        TAKOSUMI_STORE_WORKER_CONFIG_SHA256: sha256(source),
        TAKOSUMI_STORE_PUBLIC_ORIGIN: `https://${flags["--hostname"]}`,
        TAKOSUMI_STORE_EXPECTED_WORKER: String(config.name),
        TAKOSUMI_STORE_EXPECTED_DATABASE_ID: flags["--database-id"],
        TAKOSUMI_STORE_MAINTENANCE_WORKER: flags["--maintenance"],
      },
    },
  );
  return result.status ?? 1;
}

if (import.meta.main) {
  try {
    process.exitCode = main();
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}
