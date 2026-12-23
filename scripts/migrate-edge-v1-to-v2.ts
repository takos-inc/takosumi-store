#!/usr/bin/env bun

/**
 * Migrates an Edge Forms 1.0.0 (`takos-inc/edge` `1.0.1`) static or starter
 * OpenTofu module (`deploy/takoform-edge-v1/`) into a canonical Edge Forms
 * 2.0.0 (`takos-inc/edge` `~> 2.0`) module (`deploy/takoform-edge-v2/`).
 *
 * Scope (fail-closed):
 * - Static-only apps (`handlers = []`, `edge_static_asset_bundle`) -> 1 `edge_worker`
 *   resource with `assets.html_handling = "auto-trailing-slash"`.
 * - Code + static-asset apps (e.g. Homer, Dashy) -> 1 `edge_worker` resource
 *   with `code.manifest`, `assets.manifest`, explicit `assets.binding = "ASSETS"`,
 *   `run_worker_first`, `html_handling = "auto-trailing-slash"`, and `vars`.
 * - Code + optional KV starter apps (e.g. edge-starter) -> `edge_kv_namespace`
 *   resource(s) + 1 `edge_worker` resource with `bindings.kv`.
 *
 * Refuses modules declaring complex/stateful v1 resources (`edge_sqlite_database`,
 * `edge_object_bucket`, `edge_at_least_once_queue`, `edge_queue_consumer`,
 * `edge_worker_cron_trigger`, `edge_worker_custom_domain`) or child modules.
 */

import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  detectMissingExtensionlessHtmlRoutes,
  detectUnguardedAssetsFetch,
  parseHclAssignments,
  parseHclObjectAttributes,
  parseHclStringLiteral,
  resolveHclObjectExpr,
  scanHclBlockItems,
  stripHclComments,
} from "./catalog-conformance.ts";

export const DEFAULT_COMPATIBILITY_DATE = "2026-04-01";

const SUPPORTED_V1_RESOURCES = new Set([
  "edge_module_worker",
  "edge_worker_bundle",
  "edge_static_asset_bundle",
  "edge_worker_version",
  "edge_worker_deployment",
  "edge_worker_endpoint",
  "edge_kv_namespace",
]);

const RETIRED_V1_LOCAL_NAMES = new Set([
  "worker_artifact",
  "assets_artifact",
  "worker_rev",
  "assets_rev",
  "version_rev",
  "worker_bundle_revision",
  "assets_bundle_revision",
  "worker_version_name",
]);

const NOT_FOUND_HANDLING_MAP: Readonly<Record<string, string>> = {
  none: "none",
  single_page_application: "single-page-application",
  "single-page-application": "single-page-application",
  "404_page": "404-page",
  "404-page": "404-page",
};

export interface MigrateEdgeV1Options {
  readonly sourceDir: string;
  readonly outputDir?: string;
  readonly compatibilityDate?: string;
  readonly dryRun?: boolean;
}

export interface MigratedFiles {
  readonly mainTf: string;
  readonly variablesTf: string;
  readonly outputsTf: string;
}

export interface MigrateEdgeV1Report {
  readonly sourceDir: string;
  readonly outputDir: string | null;
  readonly dryRun: boolean;
  readonly workerResourceName: string;
  readonly hasCode: boolean;
  readonly hasAssets: boolean;
  readonly runWorkerFirst: boolean;
  readonly htmlHandling: string | null;
  readonly notFoundHandling: string | null;
  readonly kvNamespaces: readonly string[];
  readonly kvBindings: Readonly<Record<string, string>>;
  readonly unguardedAssetsFetchFindings: readonly string[];
  readonly cleanHtmlRoutesAutoHandled: readonly string[];
  readonly files: MigratedFiles;
}

interface ParsedKvResource {
  readonly label: string;
  readonly nameExpr: string;
}

function unwrapJsonencode(expr: string | undefined): string | null {
  if (!expr) return null;
  const clean = stripHclComments(expr).trim();
  const match = /^jsonencode\s*\(([\s\S]*)\)$/u.exec(clean);
  if (!match) return null;
  const inner = match[1]?.trim() ?? "";
  return inner.length > 0 ? inner : null;
}

function parseKvBindingsList(
  expr: string | undefined,
): Array<{ readonly name: string; readonly resourceUidExpr: string }> {
  if (!expr) return [];
  const clean = stripHclComments(expr).trim();
  if (!clean.startsWith("[") || !clean.endsWith("]")) {
    throw new Error(
      `Unsupported kv_bindings expression (expected literal list): ${clean}`,
    );
  }
  const inner = clean.slice(1, -1).trim();
  if (!inner) return [];

  const bindings: Array<{
    readonly name: string;
    readonly resourceUidExpr: string;
  }> = [];
  let i = 0;
  while (i < inner.length) {
    while (i < inner.length && (/\s/u.test(inner[i]!) || inner[i] === ",")) {
      i += 1;
    }
    if (i >= inner.length) break;
    if (inner[i] !== "{") {
      throw new Error(
        `Unsupported kv_bindings element (expected object literal): ${inner.slice(i)}`,
      );
    }
    let depth = 0;
    let inString = false;
    let escaped = false;
    const start = i;
    while (i < inner.length) {
      const ch = inner[i]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
      } else {
        if (ch === '"') inString = true;
        else if (ch === "{") depth += 1;
        else if (ch === "}") {
          depth -= 1;
          if (depth === 0) {
            i += 1;
            break;
          }
        }
      }
      i += 1;
    }
    const objExpr = inner.slice(start, i);
    const attrs = parseHclObjectAttributes(objExpr);
    const bindingName = parseHclStringLiteral(attrs?.get("name"));
    const resourceAttrs = parseHclObjectAttributes(attrs?.get("resource"));
    const uidExpr = resourceAttrs?.get("resource_uid")?.trim();
    if (!bindingName || !uidExpr) {
      throw new Error(
        `Malformed kv_bindings entry (requires literal name and resource.resource_uid): ${objExpr}`,
      );
    }
    bindings.push({ name: bindingName, resourceUidExpr: uidExpr });
  }
  return bindings;
}

function extractRawVariableBlocks(tfSources: readonly string[]): {
  readonly blocks: string[];
  readonly names: Set<string>;
} {
  const blocks: string[] = [];
  const names = new Set<string>();

  for (const raw of tfSources) {
    // Scan raw source for top-level `variable "<name>" { ... }` blocks,
    // preserving comments, validations, and exact default values verbatim.
    let i = 0;
    while (i < raw.length) {
      // Skip whitespace & comments at top level
      if (/\s/u.test(raw[i]!)) {
        i += 1;
        continue;
      }
      if (raw[i] === "#" || (raw[i] === "/" && raw[i + 1] === "/")) {
        const nl = raw.indexOf("\n", i);
        i = nl === -1 ? raw.length : nl + 1;
        continue;
      }
      if (raw[i] === "/" && raw[i + 1] === "*") {
        const end = raw.indexOf("*/", i + 2);
        i = end === -1 ? raw.length : end + 2;
        continue;
      }

      const blockStart = i;
      const headMatch = /^variable\s+"([^"]+)"\s*\{/u.exec(raw.slice(i));
      if (headMatch) {
        const varName = headMatch[1]!;
        let cursor = i + headMatch[0].length;
        let depth = 1;
        let inStr = false;
        let esc = false;
        while (cursor < raw.length && depth > 0) {
          const ch = raw[cursor]!;
          if (inStr) {
            if (esc) esc = false;
            else if (ch === "\\") esc = true;
            else if (ch === '"') inStr = false;
          } else if (ch === "#") {
            const nl = raw.indexOf("\n", cursor);
            cursor = nl === -1 ? raw.length : nl;
            continue;
          } else if (ch === "/" && raw[cursor + 1] === "/") {
            const nl = raw.indexOf("\n", cursor);
            cursor = nl === -1 ? raw.length : nl;
            continue;
          } else if (ch === "/" && raw[cursor + 1] === "*") {
            const end = raw.indexOf("*/", cursor + 2);
            cursor = end === -1 ? raw.length : end + 2;
            continue;
          } else if (ch === '"') {
            inStr = true;
          } else if (ch === "{") {
            depth += 1;
          } else if (ch === "}") {
            depth -= 1;
          }
          cursor += 1;
        }
        const blockText = raw
          .slice(blockStart, cursor)
          .replaceAll("WorkerBundle/1.0.0", "Worker/2.0.0 code")
          .replaceAll("StaticAssetBundle/1.0.0", "Worker/2.0.0 static assets");
        names.add(varName);
        blocks.push(blockText);
        i = cursor;
        continue;
      }

      // Skip any other top-level line or block
      const nl = raw.indexOf("\n", i);
      i = nl === -1 ? raw.length : nl + 1;
    }
  }

  return { blocks, names };
}

function reindentMultilineExpr(text: string, baseSpaces: number): string {
  const lines = text.split("\n");
  if (lines.length <= 1) return text;
  const rest = lines.slice(1);
  let minIndent = Number.POSITIVE_INFINITY;
  for (const line of rest) {
    if (line.trim().length === 0) continue;
    const leading = line.length - line.trimStart().length;
    if (leading < minIndent) minIndent = leading;
  }
  if (!Number.isFinite(minIndent)) minIndent = 0;
  const pad = " ".repeat(baseSpaces);
  return [
    lines[0]!,
    ...rest.map((line) =>
      line.trim().length === 0 ? "" : `${pad}${line.slice(minIndent)}`,
    ),
  ].join("\n");
}

function alignAttrLines(
  entries: ReadonlyArray<readonly [string, string]>,
  indent: string,
): string[] {
  const maxKey = entries.reduce((m, [k]) => Math.max(m, k.length), 0);
  return entries.map(([k, v]) => `${indent}${k.padEnd(maxKey)} = ${v}`);
}

export async function migrateEdgeV1Module(
  options: MigrateEdgeV1Options,
): Promise<MigrateEdgeV1Report> {
  const sourceDir = resolve(options.sourceDir);
  const outputDir = options.outputDir ? resolve(options.outputDir) : null;
  const compatibilityDate =
    options.compatibilityDate ?? DEFAULT_COMPATIBILITY_DATE;

  if (!/^\d{4}-\d{2}-\d{2}$/u.test(compatibilityDate)) {
    throw new Error(
      `Invalid compatibilityDate "${compatibilityDate}" (expected YYYY-MM-DD)`,
    );
  }
  if (!existsSync(sourceDir)) {
    throw new Error(`Source directory does not exist: ${sourceDir}`);
  }
  if (outputDir && outputDir === sourceDir) {
    throw new Error(
      "Refusing to overwrite source directory in place; specify a distinct --output directory",
    );
  }

  const tfNames = (await readdir(sourceDir, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith(".tf"))
    .map((entry) => entry.name)
    .sort();
  if (tfNames.length === 0) {
    throw new Error(`No .tf files found in ${sourceDir}`);
  }

  const tfSources = await Promise.all(
    tfNames.map((name) => readFile(join(sourceDir, name), "utf8")),
  );

  const locals = new Map<string, string>();
  const resources: Array<{
    readonly type: string;
    readonly name: string;
    readonly body: string;
  }> = [];

  for (const raw of tfSources) {
    const clean = stripHclComments(raw);
    for (const item of scanHclBlockItems(clean)) {
      if (item.kind !== "block") continue;
      if (item.type === "module") {
        throw new Error(
          `Child module calls ("${item.labels[0] ?? ""}") are not supported by static/starter migrator`,
        );
      }
      if (item.type === "locals") {
        for (const [k, v] of parseHclAssignments(item.body)) {
          locals.set(k, v);
        }
      } else if (item.type === "resource" && item.labels.length === 2) {
        resources.push({
          type: item.labels[0]!,
          name: item.labels[1]!,
          body: item.body,
        });
      }
    }
  }

  // Fail closed on unsupported resources
  for (const res of resources) {
    if (!SUPPORTED_V1_RESOURCES.has(res.type)) {
      throw new Error(
        `Unsupported v1 resource "${res.type}.${res.name}" — migrate stateful/complex modules manually`,
      );
    }
  }

  const moduleWorkers = resources.filter(
    (r) => r.type === "edge_module_worker",
  );
  const workerVersions = resources.filter(
    (r) => r.type === "edge_worker_version",
  );
  if (moduleWorkers.length !== 1 || workerVersions.length !== 1) {
    throw new Error(
      `Expected exactly 1 edge_module_worker and 1 edge_worker_version (found ${moduleWorkers.length} / ${workerVersions.length})`,
    );
  }

  const workerRes = moduleWorkers[0]!;
  const versionRes = workerVersions[0]!;
  const workerAssigns = parseHclAssignments(workerRes.body);
  const workerNameExpr =
    workerAssigns.get("name")?.trim() ?? "var.project_name";

  const versionAssigns = parseHclAssignments(versionRes.body);
  const versionSpec = resolveHclObjectExpr(versionAssigns.get("spec"), locals);
  if (!versionSpec) {
    throw new Error("Unable to parse edge_worker_version.spec object");
  }

  // Reject v1 features outside static/starter scope
  for (const unsupportedSpecKey of [
    "sqlite_bindings",
    "bucket_bindings",
    "queue_producer_bindings",
    "required_sensitive_vars",
  ]) {
    if (versionSpec.has(unsupportedSpecKey)) {
      throw new Error(
        `Unsupported edge_worker_version.spec.${unsupportedSpecKey} — migrate stateful/secret modules manually`,
      );
    }
  }
  if (
    versionAssigns.has("private_inputs_wo") ||
    versionAssigns.has("private_inputs_wo_version")
  ) {
    throw new Error(
      "Module uses private_inputs_wo — migrate secret-bearing modules manually",
    );
  }

  const hasCode =
    resources.some((r) => r.type === "edge_worker_bundle") ||
    (versionSpec.has("bundle") && versionSpec.get("bundle") !== "null");
  const hasAssets =
    resources.some((r) => r.type === "edge_static_asset_bundle") ||
    (versionSpec.has("assets") && versionSpec.get("assets") !== "null");

  if (!hasCode && !hasAssets) {
    throw new Error("edge_worker_version declares neither bundle nor assets");
  }

  const assetsSpec = hasAssets
    ? resolveHclObjectExpr(versionSpec.get("assets"), locals)
    : null;
  const rawNotFound =
    parseHclStringLiteral(assetsSpec?.get("not_found_handling")) ?? "none";
  const notFoundHandling = hasAssets
    ? NOT_FOUND_HANDLING_MAP[rawNotFound]
    : null;
  if (hasAssets && !notFoundHandling) {
    throw new Error(`Unsupported not_found_handling value: "${rawNotFound}"`);
  }
  const runWorkerFirst =
    hasCode && hasAssets
      ? assetsSpec?.get("run_worker_first")?.trim() === "true"
      : false;
  const htmlHandling = hasAssets ? "auto-trailing-slash" : null;

  // Vars extraction (unwrap vars_json = jsonencode(...))
  let varsExpr: string | null = null;
  if (versionSpec.has("vars_json")) {
    const unwrapped = unwrapJsonencode(versionSpec.get("vars_json"));
    if (!unwrapped) {
      throw new Error(
        `Unsupported vars_json expression (expected jsonencode(...)): ${versionSpec.get("vars_json")}`,
      );
    }
    varsExpr = unwrapped;
  }

  // KV namespaces & bindings
  const kvResources: ParsedKvResource[] = resources
    .filter((r) => r.type === "edge_kv_namespace")
    .map((r) => ({
      label: r.name,
      nameExpr:
        parseHclAssignments(r.body).get("name")?.trim() ?? `"${r.name}"`,
    }));
  const kvBindingsList = parseKvBindingsList(versionSpec.get("kv_bindings"));
  const kvBindings: Record<string, string> = {};
  for (const b of kvBindingsList) {
    kvBindings[b.name] = b.resourceUidExpr;
  }

  // Extract variables and verify required manifest variables exist
  const { blocks: variableBlocks, names: variableNames } =
    extractRawVariableBlocks(tfSources);
  if (
    hasCode &&
    (!variableNames.has("worker_manifest_url") ||
      !variableNames.has("worker_manifest_sha256"))
  ) {
    throw new Error(
      "Code worker module is missing worker_manifest_url or worker_manifest_sha256 variable",
    );
  }
  if (
    hasAssets &&
    (!variableNames.has("assets_manifest_url") ||
      !variableNames.has("assets_manifest_sha256"))
  ) {
    throw new Error(
      "Assets worker module is missing assets_manifest_url or assets_manifest_sha256 variable",
    );
  }

  // Local artifact checks (unguarded ASSETS.fetch & clean HTML routes)
  const unguardedAssetsFetchFindings: string[] = [];
  const cleanHtmlRoutesAutoHandled: string[] = [];
  const artifactsDir = join(sourceDir, "artifacts");
  if (hasCode && existsSync(join(artifactsDir, "worker-manifest.json"))) {
    const workerManifest = JSON.parse(
      await readFile(join(artifactsDir, "worker-manifest.json"), "utf8"),
    ) as { files?: Array<{ path?: string }> };
    for (const f of workerManifest.files ?? []) {
      if (typeof f.path !== "string") continue;
      const candidates = [
        join(artifactsDir, f.path),
        join(artifactsDir, "worker", f.path),
      ];
      const localFile = candidates.find((p) => existsSync(p));
      if (!localFile) continue;
      const jsSource = await readFile(localFile, "utf8");
      const findings = detectUnguardedAssetsFetch(jsSource);
      for (const finding of findings) {
        unguardedAssetsFetchFindings.push(`${f.path}: ${finding}`);
      }
    }
    if (unguardedAssetsFetchFindings.length > 0 && !hasAssets) {
      throw new Error(
        `Code-only worker calls env.ASSETS.fetch without an assets bundle: ${unguardedAssetsFetchFindings.join("; ")}`,
      );
    }
  }
  if (hasAssets && existsSync(join(artifactsDir, "assets-manifest.json"))) {
    const assetsManifest = JSON.parse(
      await readFile(join(artifactsDir, "assets-manifest.json"), "utf8"),
    ) as { files?: Array<{ path?: string }> };
    const assetPaths = (assetsManifest.files ?? [])
      .map((f) => f.path)
      .filter((p): p is string => typeof p === "string");
    const indexPath = [
      join(artifactsDir, "assets", "index.html"),
      join(artifactsDir, "index.html"),
    ].find((p) => existsSync(p));
    if (indexPath) {
      const indexHtml = await readFile(indexPath, "utf8");
      const htmlAudit = detectMissingExtensionlessHtmlRoutes(
        assetPaths,
        indexHtml,
      );
      cleanHtmlRoutesAutoHandled.push(...htmlAudit.brokenCleanRoutes);
    }
  }

  // Preserve non-retired user locals (e.g. worker_vars)
  const keptLocals: Array<[string, string]> = [];
  for (const [k, v] of locals) {
    if (RETIRED_V1_LOCAL_NAMES.has(k)) continue;
    keptLocals.push([k, v]);
  }

  // Build main.tf
  const mainLines: string[] = [
    "terraform {",
    '  required_version = ">= 1.11.0"',
    "",
    "  required_providers {",
    "    edge = {",
    '      source  = "registry.opentofu.org/takos-inc/edge"',
    '      version = "~> 2.0"',
    "    }",
    "  }",
    "}",
    "",
    "locals {",
  ];

  if (hasCode) {
    mainLines.push(
      "  worker_artifact = {",
      "    url    = var.worker_manifest_url",
      "    sha256 = var.worker_manifest_sha256",
      "  }",
    );
  }
  if (hasAssets) {
    if (hasCode) mainLines.push("");
    mainLines.push(
      "  assets_artifact = {",
      "    url    = var.assets_manifest_url",
      "    sha256 = var.assets_manifest_sha256",
      "  }",
    );
  }
  for (const [k, v] of keptLocals) {
    mainLines.push("");
    const indented = v.includes("\n") ? reindentMultilineExpr(v, 2) : v;
    mainLines.push(`  ${k} = ${indented}`);
  }
  mainLines.push("}", "");

  for (const kv of kvResources) {
    mainLines.push(
      `resource "edge_kv_namespace" "${kv.label}" {`,
      `  name = ${kv.nameExpr}`,
      "}",
      "",
    );
  }

  mainLines.push(
    `resource "edge_worker" "${workerRes.name}" {`,
    `  name = ${workerNameExpr}`,
    "",
    "  spec = {",
    `    compatibility_date = "${compatibilityDate}"`,
  );

  if (hasCode) {
    mainLines.push(
      "",
      "    code = {",
      "      manifest = local.worker_artifact",
      "    }",
    );
  }

  if (hasAssets && htmlHandling && notFoundHandling) {
    const assetAttrs: Array<readonly [string, string]> = [
      ["manifest", "local.assets_artifact"],
    ];
    if (hasCode) {
      assetAttrs.push(["binding", '"ASSETS"']);
      assetAttrs.push(["run_worker_first", runWorkerFirst ? "true" : "false"]);
    }
    assetAttrs.push(["html_handling", `"${htmlHandling}"`]);
    assetAttrs.push(["not_found_handling", `"${notFoundHandling}"`]);
    mainLines.push(
      "",
      "    assets = {",
      ...alignAttrLines(assetAttrs, "      "),
      "    }",
    );
  }

  if (varsExpr) {
    const formattedVars = varsExpr.includes("\n")
      ? reindentMultilineExpr(varsExpr, 4)
      : varsExpr;
    mainLines.push("", `    vars = ${formattedVars}`);
  }

  if (kvBindingsList.length > 0) {
    const kvEntries = kvBindingsList.map(
      (b) => [b.name, `{ resource_uid = ${b.resourceUidExpr} }`] as const,
    );
    mainLines.push(
      "",
      "    bindings = {",
      "      kv = {",
      ...alignAttrLines(kvEntries, "        "),
      "      }",
      "    }",
    );
  }

  mainLines.push("  }", "}", "");

  // Build outputs.tf
  const resourceIdEntries: Array<readonly [string, string]> = [
    ["worker", `edge_worker.${workerRes.name}.id`],
    ...kvResources.map(
      (kv) => [`${kv.label}_kv`, `edge_kv_namespace.${kv.label}.id`] as const,
    ),
  ];
  const outputsLines: string[] = [
    'output "launch_url" {',
    '  description = "Canonical HTTPS address assigned by the Edge Worker."',
    `  value       = edge_worker.${workerRes.name}.url`,
    "}",
    "",
    'output "app_url" {',
    '  description = "Canonical application origin without trailing slash."',
    `  value       = trimsuffix(edge_worker.${workerRes.name}.url, "/")`,
    "}",
    "",
    'output "worker_name" {',
    '  description = "Portable Edge Worker name."',
    `  value       = edge_worker.${workerRes.name}.name`,
    "}",
    "",
    'output "edge_resource_ids" {',
    '  description = "Host-assigned Edge 2.0.0 Resource UIDs created for this installation."',
    "  value = {",
    ...alignAttrLines(resourceIdEntries, "    "),
    "  }",
    "}",
    "",
  ];

  const files: MigratedFiles = {
    mainTf: mainLines.join("\n"),
    variablesTf: `${variableBlocks.join("\n\n")}\n`,
    outputsTf: outputsLines.join("\n"),
  };

  const dryRun = options.dryRun === true;
  if (!dryRun && outputDir) {
    await mkdir(outputDir, { recursive: true });
    await Promise.all([
      writeFile(join(outputDir, "main.tf"), files.mainTf, "utf8"),
      writeFile(join(outputDir, "variables.tf"), files.variablesTf, "utf8"),
      writeFile(join(outputDir, "outputs.tf"), files.outputsTf, "utf8"),
    ]);
  }

  return {
    sourceDir,
    outputDir,
    dryRun,
    workerResourceName: workerRes.name,
    hasCode,
    hasAssets,
    runWorkerFirst,
    htmlHandling,
    notFoundHandling,
    kvNamespaces: kvResources.map((kv) => kv.label),
    kvBindings,
    unguardedAssetsFetchFindings,
    cleanHtmlRoutesAutoHandled,
    files,
  };
}

export interface MigrateCliArgs {
  readonly sourceDir: string;
  readonly outputDir: string | null;
  readonly compatibilityDate: string;
  readonly dryRun: boolean;
  readonly json: boolean;
}

export function parseMigrateArgs(argv: readonly string[]): MigrateCliArgs {
  let sourceDir: string | null = null;
  let repoDir: string | null = null;
  let outputDir: string | null = null;
  let compatibilityDate = DEFAULT_COMPATIBILITY_DATE;
  let dryRun = false;
  let json = false;

  const takeValue = (flag: string, raw: string | undefined): string => {
    if (
      raw === undefined ||
      raw.trim() === "" ||
      raw.trim() !== raw ||
      raw.startsWith("-")
    ) {
      throw new Error(`Invalid or missing value for ${flag}`);
    }
    return raw;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--source") {
      sourceDir = takeValue("--source", argv[++i]);
    } else if (arg.startsWith("--source=")) {
      sourceDir = takeValue("--source", arg.slice("--source=".length));
    } else if (arg === "--repo") {
      repoDir = takeValue("--repo", argv[++i]);
    } else if (arg.startsWith("--repo=")) {
      repoDir = takeValue("--repo", arg.slice("--repo=".length));
    } else if (arg === "--output") {
      outputDir = takeValue("--output", argv[++i]);
    } else if (arg.startsWith("--output=")) {
      outputDir = takeValue("--output", arg.slice("--output=".length));
    } else if (arg === "--compatibility-date") {
      compatibilityDate = takeValue("--compatibility-date", argv[++i]);
    } else if (arg.startsWith("--compatibility-date=")) {
      compatibilityDate = takeValue(
        "--compatibility-date",
        arg.slice("--compatibility-date=".length),
      );
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  if (repoDir && sourceDir) {
    throw new Error("Pass either --repo or --source, not both");
  }
  const effectiveSource =
    sourceDir ?? (repoDir ? join(repoDir, "deploy", "takoform-edge-v1") : null);
  if (!effectiveSource) {
    throw new Error(
      "Usage: bun scripts/migrate-edge-v1-to-v2.ts (--source <dir> | --repo <repoDir>) [--output <dir>] [--compatibility-date YYYY-MM-DD] [--dry-run] [--json]",
    );
  }
  const effectiveOutput =
    outputDir ?? (repoDir ? join(repoDir, "deploy", "takoform-edge-v2") : null);
  if (!dryRun && !effectiveOutput) {
    throw new Error("Specify --output <dir> (or use --dry-run / --repo)");
  }
  return {
    sourceDir: effectiveSource,
    outputDir: effectiveOutput,
    compatibilityDate,
    dryRun,
    json,
  };
}

if (import.meta.main) {
  const args = parseMigrateArgs(process.argv.slice(2));
  const report = await migrateEdgeV1Module({
    sourceDir: args.sourceDir,
    outputDir: args.outputDir ?? undefined,
    compatibilityDate: args.compatibilityDate,
    dryRun: args.dryRun,
  });
  if (args.json) {
    process.stdout.write(
      JSON.stringify(
        {
          sourceDir: report.sourceDir,
          outputDir: report.outputDir,
          dryRun: report.dryRun,
          workerResourceName: report.workerResourceName,
          hasCode: report.hasCode,
          hasAssets: report.hasAssets,
          runWorkerFirst: report.runWorkerFirst,
          htmlHandling: report.htmlHandling,
          notFoundHandling: report.notFoundHandling,
          kvNamespaces: report.kvNamespaces,
          kvBindings: report.kvBindings,
          unguardedAssetsFetchFindings: report.unguardedAssetsFetchFindings,
          cleanHtmlRoutesAutoHandled: report.cleanHtmlRoutesAutoHandled,
        },
        null,
        2,
      ) + "\n",
    );
  } else {
    process.stdout.write(
      `Migrated ${report.sourceDir} -> ${report.dryRun ? "(dry-run)" : report.outputDir} ` +
        `(code=${report.hasCode}, assets=${report.hasAssets}, kv=${report.kvNamespaces.length}, ` +
        `assetsFetchWarnings=${report.unguardedAssetsFetchFindings.length}, ` +
        `autoHandledCleanRoutes=${report.cleanHtmlRoutesAutoHandled.length})\n`,
    );
  }
}
