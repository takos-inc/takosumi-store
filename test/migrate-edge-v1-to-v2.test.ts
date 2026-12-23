import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  auditModuleDirectory,
  SUPPORTED_EDGE_FORMS_BY_VERSION,
} from "../scripts/catalog-conformance.ts";
import {
  migrateEdgeV1Module,
  parseMigrateArgs,
} from "../scripts/migrate-edge-v1-to-v2.ts";

const tempDirs: string[] = [];

async function makeTempTree(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "migrate-edge-v1-to-v2-"));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content, "utf8");
  }
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("migrate-edge-v1-to-v2", () => {
  test("migrates a static-only Edge 1.0.1 module (with clean HTML routes) into a 1-resource Edge 2.0.0 module", async () => {
    const repoDir = await makeTempTree({
      "deploy/takoform-edge-v1/main.tf": `
terraform {
  required_version = ">= 1.11.0"
  required_providers {
    edge = {
      source  = "registry.opentofu.org/takos-inc/edge"
      version = "~> 1.0"
    }
  }
}
locals {
  assets_artifact = {
    url    = var.assets_manifest_url
    sha256 = var.assets_manifest_sha256
  }
  assets_rev  = substr(sha256(jsonencode(local.assets_artifact)), 0, 8)
  version_rev = substr(sha256(jsonencode({ assets = local.assets_rev })), 0, 8)
}
resource "edge_module_worker" "app" {
  name = var.project_name
}
resource "edge_static_asset_bundle" "assets" {
  name = "\${var.project_name}-a-\${local.assets_rev}"
  spec = { artifact = local.assets_artifact }
  lifecycle { create_before_destroy = true }
}
resource "edge_worker_version" "app" {
  name = "\${var.project_name}-v-\${local.version_rev}"
  spec = {
    worker   = { resource_uid = edge_module_worker.app.id }
    handlers = []
    assets = {
      bundle             = { resource_uid = edge_static_asset_bundle.assets.id }
      run_worker_first   = false
      not_found_handling = "single_page_application"
    }
  }
  lifecycle { create_before_destroy = true }
}
resource "edge_worker_deployment" "app" {
  name = "\${var.project_name}-deploy"
  spec = {
    worker   = { resource_uid = edge_module_worker.app.id }
    versions = [{ worker_version = { resource_uid = edge_worker_version.app.id }, weight = 10000 }]
  }
}
resource "edge_worker_endpoint" "app" {
  name = "\${var.project_name}-endpoint"
  spec = { worker = { resource_uid = edge_module_worker.app.id } }
  depends_on = [edge_worker_deployment.app]
}
`,
      "deploy/takoform-edge-v1/variables.tf": `
variable "project_name" {
  type    = string
  default = "json-crack"
}
variable "assets_manifest_url" {
  description = "Immutable StaticAssetBundle/1.0.0 manifest."
  type        = string
  default     = "https://cdn.takosumi.com/json-crack/assets-manifest.json"
}
variable "assets_manifest_sha256" {
  description = "SHA-256 of StaticAssetBundle/1.0.0 manifest."
  type        = string
  default     = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
}
`,
      "deploy/takoform-edge-v1/artifacts/assets-manifest.json": JSON.stringify({
        files: [
          {
            path: "index.html",
            url: "https://cdn.takosumi.com/json-crack/index.html",
            sha256: "a".repeat(64),
            mediaType: "text/html",
          },
          {
            path: "editor.html",
            url: "https://cdn.takosumi.com/json-crack/editor.html",
            sha256: "b".repeat(64),
            mediaType: "text/html",
          },
        ],
      }),
      "deploy/takoform-edge-v1/artifacts/assets/index.html":
        '<html><body><a href="/editor">Editor</a></body></html>',
    });

    const outDir = join(repoDir, "deploy", "takoform-edge-v2");
    const report = await migrateEdgeV1Module({
      sourceDir: join(repoDir, "deploy", "takoform-edge-v1"),
      outputDir: outDir,
    });

    expect(report.hasCode).toBe(false);
    expect(report.hasAssets).toBe(true);
    expect(report.htmlHandling).toBe("auto-trailing-slash");
    expect(report.notFoundHandling).toBe("single-page-application");
    expect(report.cleanHtmlRoutesAutoHandled).toEqual(["editor"]);

    const mainTf = await readFile(join(outDir, "main.tf"), "utf8");
    expect(mainTf).toContain('version = "~> 2.0"');
    expect(mainTf).toContain('resource "edge_worker" "app"');
    expect(mainTf).toContain('html_handling      = "auto-trailing-slash"');
    expect(mainTf).toContain('not_found_handling = "single-page-application"');
    expect(mainTf).not.toContain("run_worker_first");
    expect(mainTf).not.toContain('binding            = "ASSETS"');

    const variablesTf = await readFile(join(outDir, "variables.tf"), "utf8");
    expect(variablesTf).toContain("Worker/2.0.0 static assets");
    expect(variablesTf).toContain(
      "https://cdn.takosumi.com/json-crack/assets-manifest.json",
    );
    expect(variablesTf).toContain(
      "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
    );

    const audit = await auditModuleDirectory(
      repoDir,
      "deploy/takoform-edge-v2",
      {
        expectedEdgeProviderVersion: "2.0.0",
        allowedForms: SUPPORTED_EDGE_FORMS_BY_VERSION["2.0.0"],
      },
    );
    expect(audit.declaredForms).toEqual(["Worker/2.0.0"]);
    expect(audit.isStaticOnly).toBe(true);
    expect(audit.htmlHandling).toBe("auto-trailing-slash");
    expect(
      audit.violations.filter((v) => v.code !== "missing_terraform_lockfile"),
    ).toEqual([]);
  });

  test("migrates a code + assets + vars dashboard module (Homer pattern) with explicit assets.binding and detects unguarded ASSETS.fetch", async () => {
    const repoDir = await makeTempTree({
      "deploy/takoform-edge-v1/main.tf": `
terraform {
  required_providers {
    edge = {
      source  = "registry.opentofu.org/takos-inc/edge"
      version = "~> 1.0"
    }
  }
}
locals {
  worker_artifact = { url = var.worker_manifest_url, sha256 = var.worker_manifest_sha256 }
  assets_artifact = { url = var.assets_manifest_url, sha256 = var.assets_manifest_sha256 }
  worker_vars = {
    SITE_TITLE    = trimspace(var.site_title)
    SITE_SUBTITLE = trimspace(var.site_subtitle)
  }
  worker_rev  = substr(sha256(jsonencode(local.worker_artifact)), 0, 16)
  assets_rev  = substr(sha256(jsonencode(local.assets_artifact)), 0, 16)
  version_rev = substr(sha256(jsonencode({ w = local.worker_rev })), 0, 16)
}
resource "edge_module_worker" "app" { name = var.project_name }
resource "edge_worker_bundle" "app" {
  name = "\${var.project_name}-w-\${local.worker_rev}"
  spec = { artifact = local.worker_artifact }
  lifecycle { create_before_destroy = true }
}
resource "edge_static_asset_bundle" "assets" {
  name = "\${var.project_name}-a-\${local.assets_rev}"
  spec = { artifact = local.assets_artifact }
  lifecycle { create_before_destroy = true }
}
resource "edge_worker_version" "app" {
  name = "\${var.project_name}-v-\${local.version_rev}"
  spec = {
    worker    = { resource_uid = edge_module_worker.app.id }
    bundle    = { resource_uid = edge_worker_bundle.app.id }
    handlers  = ["fetch"]
    vars_json = jsonencode(local.worker_vars)
    assets = {
      bundle             = { resource_uid = edge_static_asset_bundle.assets.id }
      run_worker_first   = true
      not_found_handling = "single_page_application"
    }
  }
  lifecycle { create_before_destroy = true }
}
resource "edge_worker_deployment" "app" {
  name = "\${var.project_name}-deploy"
  spec = {
    worker   = { resource_uid = edge_module_worker.app.id }
    versions = [{ worker_version = { resource_uid = edge_worker_version.app.id }, weight = 10000 }]
  }
}
resource "edge_worker_endpoint" "app" {
  name = "\${var.project_name}-endpoint"
  spec = { worker = { resource_uid = edge_module_worker.app.id } }
  depends_on = [edge_worker_deployment.app]
}
`,
      "deploy/takoform-edge-v1/variables.tf": `
variable "project_name" {
  type    = string
  default = "homer"
}
variable "site_title" {
  type    = string
  default = "My Dashboard"
}
variable "site_subtitle" {
  type    = string
  default = "Personal Startpage"
}
variable "worker_manifest_url" {
  description = "WorkerBundle/1.0.0 manifest."
  type        = string
  default     = "https://cdn.takosumi.com/homer/worker-manifest.json"
}
variable "worker_manifest_sha256" {
  type    = string
  default = "1111111111111111111111111111111111111111111111111111111111111111"
}
variable "assets_manifest_url" {
  description = "StaticAssetBundle/1.0.0 manifest."
  type        = string
  default     = "https://cdn.takosumi.com/homer/assets-manifest.json"
}
variable "assets_manifest_sha256" {
  type    = string
  default = "2222222222222222222222222222222222222222222222222222222222222222"
}
`,
      "deploy/takoform-edge-v1/artifacts/worker-manifest.json": JSON.stringify({
        entrypoint: "index.mjs",
        files: [{ path: "index.mjs" }],
      }),
      "deploy/takoform-edge-v1/artifacts/worker/index.mjs":
        "export default { async fetch(req, env) { return env.ASSETS.fetch(req); } };",
    });

    const outDir = join(repoDir, "deploy", "takoform-edge-v2");
    const report = await migrateEdgeV1Module({
      sourceDir: join(repoDir, "deploy", "takoform-edge-v1"),
      outputDir: outDir,
    });

    expect(report.hasCode).toBe(true);
    expect(report.hasAssets).toBe(true);
    expect(report.runWorkerFirst).toBe(true);
    expect(report.unguardedAssetsFetchFindings.length).toBeGreaterThan(0);

    const mainTf = await readFile(join(outDir, "main.tf"), "utf8");
    expect(mainTf).toContain('binding            = "ASSETS"');
    expect(mainTf).toContain("run_worker_first   = true");
    expect(mainTf).toContain("vars = local.worker_vars");
    expect(mainTf).toContain("SITE_TITLE    = trimspace(var.site_title)");

    const audit = await auditModuleDirectory(
      repoDir,
      "deploy/takoform-edge-v2",
      {
        expectedEdgeProviderVersion: "2.0.0",
        allowedForms: SUPPORTED_EDGE_FORMS_BY_VERSION["2.0.0"],
      },
    );
    expect(audit.declaredForms).toEqual(["Worker/2.0.0"]);
    expect(audit.hasDeclaredAssetsBinding).toBe(true);
    expect(
      audit.violations.filter((v) => v.code !== "missing_terraform_lockfile"),
    ).toEqual([]);
  });

  test("migrates a starter code + KV module into edge_kv_namespace + edge_worker", async () => {
    const repoDir = await makeTempTree({
      "v1/main.tf": `
terraform {
  required_providers {
    edge = { source = "registry.opentofu.org/takos-inc/edge", version = "~> 1.0" }
  }
}
locals {
  worker_artifact = { url = var.worker_manifest_url, sha256 = var.worker_manifest_sha256 }
  worker_vars     = { GREETING = trimspace(var.greeting) }
}
resource "edge_module_worker" "app" { name = var.project_name }
resource "edge_kv_namespace" "counter" { name = "\${var.project_name}-counter" }
resource "edge_worker_bundle" "app" {
  name = "\${var.project_name}-b"
  spec = { artifact = local.worker_artifact }
  lifecycle { create_before_destroy = true }
}
resource "edge_worker_version" "app" {
  name = "\${var.project_name}-v"
  spec = {
    worker    = { resource_uid = edge_module_worker.app.id }
    bundle    = { resource_uid = edge_worker_bundle.app.id }
    handlers  = ["fetch"]
    vars_json = jsonencode(local.worker_vars)
    kv_bindings = [{
      name     = "COUNTER"
      resource = { resource_uid = edge_kv_namespace.counter.id }
    }]
  }
  lifecycle { create_before_destroy = true }
}
resource "edge_worker_deployment" "app" { name = "d", spec = { worker = { resource_uid = edge_module_worker.app.id }, versions = [] } }
resource "edge_worker_endpoint" "app" { name = "e", spec = { worker = { resource_uid = edge_module_worker.app.id } } }
`,
      "v1/variables.tf": `
variable "project_name" { default = "starter" }
variable "greeting" { default = "Hi" }
variable "worker_manifest_url" { default = "https://cdn.takosumi.com/s/worker-manifest.json" }
variable "worker_manifest_sha256" { default = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }
`,
    });

    const report = await migrateEdgeV1Module({
      sourceDir: join(repoDir, "v1"),
      outputDir: join(repoDir, "v2"),
    });
    expect(report.kvNamespaces).toEqual(["counter"]);
    expect(report.kvBindings).toEqual({
      COUNTER: "edge_kv_namespace.counter.id",
    });
    expect(report.files.mainTf).toContain(
      "COUNTER = { resource_uid = edge_kv_namespace.counter.id }",
    );
    expect(report.files.outputsTf).toContain(
      "counter_kv = edge_kv_namespace.counter.id",
    );
  });

  test("fails closed on stateful resources, code-only unguarded ASSETS.fetch, same-dir output, and bad CLI flags", async () => {
    const statefulDir = await makeTempTree({
      "v1/main.tf": `
resource "edge_module_worker" "app" { name = "app" }
resource "edge_sqlite_database" "db" { name = "db" }
resource "edge_worker_version" "app" { name = "v", spec = { worker = { resource_uid = edge_module_worker.app.id } } }
`,
    });
    await expect(
      migrateEdgeV1Module({
        sourceDir: join(statefulDir, "v1"),
        dryRun: true,
      }),
    ).rejects.toThrow("Unsupported v1 resource");

    const codeOnlyAssetsFetchDir = await makeTempTree({
      "v1/main.tf": `
resource "edge_module_worker" "app" {
  name = "app"
}
resource "edge_worker_bundle" "app" {
  name = "b"
  spec = { artifact = {} }
}
resource "edge_worker_version" "app" {
  name = "v"
  spec = {
    worker   = { resource_uid = edge_module_worker.app.id }
    bundle   = { resource_uid = edge_worker_bundle.app.id }
    handlers = ["fetch"]
  }
}
`,
      "v1/variables.tf": `
variable "worker_manifest_url" { default = "https://cdn.takosumi.com/a/worker-manifest.json" }
variable "worker_manifest_sha256" { default = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }
`,
      "v1/artifacts/worker-manifest.json": JSON.stringify({
        entrypoint: "index.js",
        files: [{ path: "index.js" }],
      }),
      "v1/artifacts/index.js":
        "export default { fetch(req, env) { return env.ASSETS.fetch(req); } };",
    });
    await expect(
      migrateEdgeV1Module({
        sourceDir: join(codeOnlyAssetsFetchDir, "v1"),
        dryRun: true,
      }),
    ).rejects.toThrow("Code-only worker calls env.ASSETS.fetch");

    await expect(
      migrateEdgeV1Module({
        sourceDir: join(codeOnlyAssetsFetchDir, "v1"),
        outputDir: join(codeOnlyAssetsFetchDir, "v1"),
      }),
    ).rejects.toThrow("Refusing to overwrite source directory");

    expect(() => parseMigrateArgs([])).toThrow("Usage:");
    expect(() => parseMigrateArgs(["--unknown"])).toThrow("Unknown CLI");
    expect(() => parseMigrateArgs(["--repo", "/a", "--source", "/b"])).toThrow(
      "not both",
    );
    expect(() => parseMigrateArgs(["--source", "/a"])).toThrow("--output");
    expect(
      parseMigrateArgs(["--repo=/tmp/demo", "--dry-run", "--json"]),
    ).toEqual({
      sourceDir: "/tmp/demo/deploy/takoform-edge-v1",
      outputDir: "/tmp/demo/deploy/takoform-edge-v2",
      compatibilityDate: "2026-04-01",
      dryRun: true,
      json: true,
    });
  });

  test("rejects manifest path traversal, symlink escapes, and symlinked output targets (fail closed)", async () => {
    const baseMain = `
resource "edge_module_worker" "app" { name = "app" }
resource "edge_worker_bundle" "app" { name = "b", spec = { artifact = {} } }
resource "edge_worker_version" "app" {
  name = "v"
  spec = {
    worker   = { resource_uid = edge_module_worker.app.id }
    bundle   = { resource_uid = edge_worker_bundle.app.id }
    handlers = ["fetch"]
  }
}
`;
    const baseVars = `
variable "worker_manifest_url" { default = "https://cdn.takosumi.com/a/worker-manifest.json" }
variable "worker_manifest_sha256" { default = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }
`;

    // 1. Path traversal (`..`) inside worker-manifest.json files[].path
    const traversalDir = await makeTempTree({
      "v1/main.tf": baseMain,
      "v1/variables.tf": baseVars,
      "v1/artifacts/worker-manifest.json": JSON.stringify({
        entrypoint: "index.js",
        files: [{ path: "../../outside.js" }],
      }),
      "outside.js":
        "export default { fetch() { return new Response('ok'); } };",
    });
    await expect(
      migrateEdgeV1Module({
        sourceDir: join(traversalDir, "v1"),
        dryRun: true,
      }),
    ).rejects.toThrow("Unsafe path segment");

    // 2. Symlinked worker-manifest.json / index.html / worker JS inside artifacts/
    const symlinkArtifactDir = await makeTempTree({
      "v1/main.tf": baseMain,
      "v1/variables.tf": baseVars,
      "v1/artifacts/worker-manifest.json": JSON.stringify({
        entrypoint: "index.js",
        files: [{ path: "index.js" }],
      }),
      "outside.js":
        "export default { fetch() { return new Response('ok'); } };",
    });
    await symlink(
      join(symlinkArtifactDir, "outside.js"),
      join(symlinkArtifactDir, "v1", "artifacts", "index.js"),
    );
    await expect(
      migrateEdgeV1Module({
        sourceDir: join(symlinkArtifactDir, "v1"),
        dryRun: true,
      }),
    ).rejects.toThrow("Refusing unsafe artifact path");

    // 3. Symlinked outputDir pointing back at sourceDir
    const symlinkOutDir = await makeTempTree({
      "v1/main.tf": baseMain,
      "v1/variables.tf": baseVars,
    });
    await symlink(join(symlinkOutDir, "v1"), join(symlinkOutDir, "v2-link"));
    await expect(
      migrateEdgeV1Module({
        sourceDir: join(symlinkOutDir, "v1"),
        outputDir: join(symlinkOutDir, "v2-link"),
      }),
    ).rejects.toThrow("Refusing to write to symlinked output directory");

    // 4. Symlinked pre-existing output file (main.tf -> outside)
    const symlinkFileOutDir = await makeTempTree({
      "v1/main.tf": baseMain,
      "v1/variables.tf": baseVars,
      "outside.tf": "# do not overwrite\n",
      "v2/.keep": "",
    });
    await symlink(
      join(symlinkFileOutDir, "outside.tf"),
      join(symlinkFileOutDir, "v2", "main.tf"),
    );
    await expect(
      migrateEdgeV1Module({
        sourceDir: join(symlinkFileOutDir, "v1"),
        outputDir: join(symlinkFileOutDir, "v2"),
      }),
    ).rejects.toThrow("Refusing to overwrite symlink");
  });

  test("fails closed on unresolvable merge() arguments, data blocks, and unsupported spec keys/handlers", async () => {
    const varsTf = `
variable "worker_manifest_url" { default = "https://cdn.takosumi.com/a/worker-manifest.json" }
variable "worker_manifest_sha256" { default = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }
`;

    // 1. Unresolvable merge() argument in edge_worker_version.spec
    const unresolvableMergeDir = await makeTempTree({
      "v1/main.tf": `
resource "edge_module_worker" "app" { name = "app" }
resource "edge_worker_bundle" "app" { name = "b", spec = { artifact = {} } }
resource "edge_worker_version" "app" {
  name = "v"
  spec = merge(
    { worker = { resource_uid = edge_module_worker.app.id }, bundle = { resource_uid = edge_worker_bundle.app.id } },
    var.extra_spec_overrides,
  )
}
`,
      "v1/variables.tf": varsTf,
    });
    await expect(
      migrateEdgeV1Module({
        sourceDir: join(unresolvableMergeDir, "v1"),
        dryRun: true,
      }),
    ).rejects.toThrow("Unable to strictly parse edge_worker_version.spec");

    // 2. Top-level data block
    const dataBlockDir = await makeTempTree({
      "v1/main.tf": `
data "http" "manifest" { url = "https://example.com/m.json" }
resource "edge_module_worker" "app" { name = "app" }
resource "edge_worker_bundle" "app" { name = "b", spec = { artifact = {} } }
resource "edge_worker_version" "app" {
  name = "v"
  spec = {
    worker   = { resource_uid = edge_module_worker.app.id }
    bundle   = { resource_uid = edge_worker_bundle.app.id }
    handlers = ["fetch"]
  }
}
`,
      "v1/variables.tf": varsTf,
    });
    await expect(
      migrateEdgeV1Module({
        sourceDir: join(dataBlockDir, "v1"),
        dryRun: true,
      }),
    ).rejects.toThrow('Unsupported data source block "data.http.manifest"');

    // 3. Closed allowlist catches actor_bindings / service_bindings / compatibility_flags
    for (const key of [
      "actor_bindings",
      "durable_object_bindings",
      "service_bindings",
      "compatibility_flags",
    ]) {
      const dir = await makeTempTree({
        "v1/main.tf": `
resource "edge_module_worker" "app" { name = "app" }
resource "edge_worker_bundle" "app" { name = "b", spec = { artifact = {} } }
resource "edge_worker_version" "app" {
  name = "v"
  spec = {
    worker   = { resource_uid = edge_module_worker.app.id }
    bundle   = { resource_uid = edge_worker_bundle.app.id }
    handlers = ["fetch"]
    ${key}   = []
  }
}
`,
        "v1/variables.tf": varsTf,
      });
      await expect(
        migrateEdgeV1Module({ sourceDir: join(dir, "v1"), dryRun: true }),
      ).rejects.toThrow(`Unsupported edge_worker_version.spec.${key}`);
    }

    // 4. Rejects non-fetch handlers (e.g. scheduled / queue)
    const scheduledDir = await makeTempTree({
      "v1/main.tf": `
resource "edge_module_worker" "app" { name = "app" }
resource "edge_worker_bundle" "app" { name = "b", spec = { artifact = {} } }
resource "edge_worker_version" "app" {
  name = "v"
  spec = {
    worker   = { resource_uid = edge_module_worker.app.id }
    bundle   = { resource_uid = edge_worker_bundle.app.id }
    handlers = ["fetch", "scheduled"]
  }
}
`,
      "v1/variables.tf": varsTf,
    });
    await expect(
      migrateEdgeV1Module({
        sourceDir: join(scheduledDir, "v1"),
        dryRun: true,
      }),
    ).rejects.toThrow(
      'Unsupported edge_worker_version.spec.handlers entry "scheduled"',
    );
  });
});
