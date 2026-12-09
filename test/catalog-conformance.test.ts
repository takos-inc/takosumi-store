import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  auditModuleDirectory,
  checkCatalogConformance,
  extractHclExecutableCode,
  parseLsRemoteOutput,
  selectTargetGitRef,
  verifyArtifactManifests,
  type GitRemoteRef,
} from "../scripts/catalog-conformance.ts";

function sha256(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

async function withTempRepo(
  fn: (repoDir: string) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "store-conformance-test-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const VALID_EDGE_MAIN_TF = `
locals {
  worker_artifact = {
    url    = var.worker_manifest_url
    sha256 = var.worker_manifest_sha256
  }
  schema_artifact = {
    url    = var.schema_manifest_url
    sha256 = var.schema_manifest_sha256
  }
  worker_rev = substr(sha256(jsonencode(local.worker_artifact)), 0, 16)
  schema_rev = substr(sha256(jsonencode(local.schema_artifact)), 0, 16)
  version_name = "\${var.project_name}-ver-\${substr(sha256(jsonencode({
    bundle = local.worker_rev
    schema = local.schema_rev
  })), 0, 16)}"
}

# Comments mentioning timestamp() or uuid() must not trigger false positives.
resource "edge_sqlite_migration_set" "schema" {
  name = "\${var.project_name}-schema-\${local.schema_rev}"
  lifecycle {
    create_before_destroy = true
  }
}

resource "edge_sqlite_migration_application" "schema" {
  name = "\${var.project_name}-apply-\${local.schema_rev}"
  lifecycle {
    create_before_destroy = true
  }
}

resource "edge_worker_bundle" "app" {
  name = "\${var.project_name}-bundle-\${local.worker_rev}"
  lifecycle {
    create_before_destroy = true
  }
}

resource "edge_worker_version" "app" {
  name = local.version_name
  lifecycle {
    create_before_destroy = true
  }
}
`;

const VALID_OUTPUTS_TF = `
output "launch_url" {
  description = "App URL (does not use timestamp() in code)"
  value       = "https://app.example.com/"
}

output "secret_token" {
  value     = "hidden"
  sensitive = true
}
`;

function makeVariablesTf(
  workerUrl: string,
  workerSha: string,
  schemaUrl?: string,
  schemaSha?: string,
): string {
  return `
variable "project_name" {
  type    = string
  default = "demo"
}
variable "worker_manifest_url" {
  type    = string
  default = "${workerUrl}"
}
variable "worker_manifest_sha256" {
  type    = string
  default = "${workerSha}"
}
${
  schemaUrl && schemaSha
    ? `variable "schema_manifest_url" {
  type    = string
  default = "${schemaUrl}"
}
variable "schema_manifest_sha256" {
  type    = string
  default = "${schemaSha}"
}`
    : ""
}
`;
}

describe("catalog conformance — Git ref & SemVer resolution", () => {
  test("selects highest numeric SemVer tag (preferring peeled commit over annotated tag SHA)", () => {
    const refs = parseLsRemoteOutput(`
1111111111111111111111111111111111111111\tHEAD
2222222222222222222222222222222222222222\trefs/heads/main
3333333333333333333333333333333333333333\trefs/tags/v0.1.9
4444444444444444444444444444444444444444\trefs/tags/v0.1.14
5555555555555555555555555555555555555555\trefs/tags/v0.1.14^{}
6666666666666666666666666666666666666666\trefs/tags/v0.1.14-rc.1
`);
    expect(selectTargetGitRef(refs)).toEqual({
      ref: "v0.1.14",
      commit: "5555555555555555555555555555555555555555",
    });
    expect(selectTargetGitRef(refs, "v0.1.9")).toEqual({
      ref: "v0.1.9",
      commit: "3333333333333333333333333333333333333333",
    });
    expect(selectTargetGitRef(refs, "v9.9.9")).toBeNull();
  });

  test("falls back to HEAD when repository has no SemVer tags", () => {
    const refs: GitRemoteRef[] = [
      { ref: "HEAD", commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
      {
        ref: "refs/heads/main",
        commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      },
    ];
    expect(selectTargetGitRef(refs)).toEqual({
      ref: "HEAD",
      commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    });
  });
});

describe("catalog conformance — module HCL, lockfile, manifest, and volatile call checks", () => {
  test("passes a compliant Edge 1.0.0 module with lockfile, outputName/originOutput, CBD, and content-addressed names", () =>
    withTempRepo(async (repoDir) => {
      const modDir = join(repoDir, "deploy/edge");
      await mkdir(modDir, { recursive: true });
      await mkdir(join(repoDir, ".well-known"), { recursive: true });
      await writeFile(join(modDir, "main.tf"), VALID_EDGE_MAIN_TF);
      await writeFile(join(modDir, "outputs.tf"), VALID_OUTPUTS_TF);
      await writeFile(
        join(modDir, "variables.tf"),
        makeVariablesTf(
          "https://artifacts.takosumi.com/worker-manifest.json",
          "a".repeat(64),
          "https://artifacts.takosumi.com/schema-manifest.json",
          "b".repeat(64),
        ),
      );
      await writeFile(
        join(modDir, ".terraform.lock.hcl"),
        'provider "registry.opentofu.org/takos-inc/edge" {\n  version = "1.0.0"\n}\n',
      );
      await writeFile(
        join(repoDir, ".well-known/takosumi.json"),
        JSON.stringify({
          apiVersion: "takosumi.com/v2.6",
          kind: "Repository",
          install: {
            modules: {
              "deploy/edge": {
                requires: [
                  {
                    kind: "identity.oidc",
                    originOutput: "launch_url",
                  },
                ],
                interfaces: [
                  {
                    spec: {
                      inputs: {
                        url: { source: "output", outputName: "launch_url" },
                      },
                    },
                  },
                ],
              },
            },
          },
        }),
      );

      const audit = auditModuleDirectory(repoDir, "deploy/edge");
      expect(audit.violations).toEqual([]);
      expect(audit.hasLockfile).toBe(true);
      expect(audit.hasTakosumiManifest).toBe(true);
      expect(audit.tfFileCount).toBe(3);
      expect(audit.rotatableResources).toEqual([
        "edge_sqlite_migration_set.schema",
        "edge_sqlite_migration_application.schema",
        "edge_worker_bundle.app",
        "edge_worker_version.app",
      ]);
      expect(audit.artifactPins).toHaveLength(2);
    }));

  test("flags missing lockfile, undeclared or sensitive outputs, missing CBD, non-content-addressed names, and volatile calls", () =>
    withTempRepo(async (repoDir) => {
      const modDir = join(repoDir, "deploy/bad");
      await mkdir(modDir, { recursive: true });
      await mkdir(join(repoDir, ".well-known"), { recursive: true });
      await writeFile(
        join(modDir, "main.tf"),
        `
resource "edge_worker_bundle" "app" {
  name = "\${var.project_name}-static"
}

resource "edge_worker_version" "app" {
  name = "\${var.project_name}-\${timestamp()}"
  lifecycle {
    create_before_destroy = true
  }
}

locals {
  bad_id = uuid()
  bad_plan = plantimestamp()
}
`,
      );
      await writeFile(join(modDir, "outputs.tf"), VALID_OUTPUTS_TF);
      await writeFile(
        join(repoDir, ".well-known/takosumi.json"),
        JSON.stringify({
          install: {
            modules: {
              "deploy/bad": {
                requires: [
                  { kind: "identity.oidc", originOutput: "secret_token" },
                ],
                interfaces: [
                  {
                    spec: {
                      inputs: {
                        url: { source: "output", outputName: "nonexistent" },
                      },
                    },
                  },
                ],
              },
            },
          },
        }),
      );

      const audit = auditModuleDirectory(repoDir, "deploy/bad");
      const codes = audit.violations.map((v) => v.code);
      expect(codes).toContain("missing_terraform_lockfile");
      expect(codes).toContain("takosumi_manifest_restricted_output");
      expect(codes).toContain("takosumi_manifest_undeclared_output");
      expect(codes).toContain("missing_create_before_destroy");
      expect(codes).toContain("non_content_addressed_name");
      expect(codes).toContain("volatile_function_call");
      expect(codes).toContain("missing_worker_manifest_defaults");
      const volatileMsgs = audit.violations
        .filter((v) => v.code === "volatile_function_call")
        .map((v) => v.message)
        .join("\n");
      expect(volatileMsgs).toContain("timestamp()");
      expect(volatileMsgs).toContain("uuid()");
      expect(volatileMsgs).toContain("plantimestamp()");
    }));

  test("extractHclExecutableCode keeps template interpolations while ignoring comments and plain text", () => {
    const code = extractHclExecutableCode(`
      # timestamp() in comment
      /* uuid() in block comment */
      description = "Mentioning plantimestamp() in docs is fine"
      bad = "prefix-\${timestamp()}-suffix"
    `);
    expect(code).not.toContain("uuid()");
    expect(code).not.toContain("plantimestamp()");
    expect(code).toContain("timestamp()");
  });
});

describe("catalog conformance — artifact manifest & referenced file reachability", () => {
  test("verifies direct HTTP 200 identity manifests and all referenced files, and rejects redirects, compression, or hash mismatches", async () => {
    const workerJs =
      "export default { fetch() { return new Response('ok'); } };\n";
    const sql = "CREATE TABLE t (id TEXT);\n";
    const workerManifest = JSON.stringify({
      entrypoint: "index.mjs",
      files: [
        {
          path: "index.mjs",
          url: "https://cdn.takosumi.com/artifacts/v1/index.mjs",
          sha256: sha256(workerJs),
          mediaType: "application/javascript+module",
        },
      ],
    });
    const schemaManifest = JSON.stringify({
      files: [
        {
          path: "migrations/0001.sql",
          url: "https://cdn.takosumi.com/artifacts/v1/migrations/0001.sql",
          sha256: sha256(sql),
          mediaType: "application/sql",
        },
      ],
    });

    const served = new Map<string, string>([
      [
        "https://cdn.takosumi.com/artifacts/v1/worker-manifest.json",
        workerManifest,
      ],
      [
        "https://cdn.takosumi.com/artifacts/v1/schema-manifest.json",
        schemaManifest,
      ],
      ["https://cdn.takosumi.com/artifacts/v1/index.mjs", workerJs],
      ["https://cdn.takosumi.com/artifacts/v1/migrations/0001.sql", sql],
    ]);
    const seenInits: Array<RequestInit | undefined> = [];
    const okFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seenInits.push(init);
      const body = served.get(String(input));
      return new Response(body ?? "not found", {
        status: body ? 200 : 404,
      });
    }) as unknown as typeof fetch;

    const ok = await verifyArtifactManifests(
      [
        {
          kind: "worker",
          url: "https://cdn.takosumi.com/artifacts/v1/worker-manifest.json",
          sha256: sha256(workerManifest),
        },
        {
          kind: "schema",
          url: "https://cdn.takosumi.com/artifacts/v1/schema-manifest.json",
          sha256: sha256(schemaManifest),
        },
      ],
      okFetch,
    );
    expect(ok.violations).toEqual([]);
    expect(ok.manifests).toHaveLength(2);
    expect(seenInits).toHaveLength(4);
    for (const init of seenInits) {
      expect(init?.redirect).toBe("manual");
      expect(init?.credentials).toBe("omit");
      expect(
        (init?.headers as Record<string, string>)?.["accept-encoding"],
      ).toBe("identity");
    }

    // 302 redirect MUST fail.
    const redirectFetch = (async () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://release-assets.githubusercontent.com/x" },
      })) as unknown as typeof fetch;
    const redirectRes = await verifyArtifactManifests(
      [
        {
          kind: "worker",
          url: "https://github.com/takos-inc/yurucommu/releases/download/v1/worker-manifest.json",
          sha256: sha256(workerManifest),
        },
      ],
      redirectFetch,
    );
    expect(redirectRes.violations.map((v) => v.code)).toEqual([
      "artifact_manifest_unreachable",
    ]);

    // Compressed content-encoding MUST fail.
    const gzipFetch = (async () =>
      new Response(workerManifest, {
        status: 200,
        headers: { "content-encoding": "gzip" },
      })) as unknown as typeof fetch;
    const gzipRes = await verifyArtifactManifests(
      [
        {
          kind: "worker",
          url: "https://cdn.takosumi.com/artifacts/v1/worker-manifest.json",
          sha256: sha256(workerManifest),
        },
      ],
      gzipFetch,
    );
    expect(gzipRes.violations[0]?.message).toContain("content-encoding");

    // Referenced file digest mismatch MUST fail.
    const badFileFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("index.mjs")) {
        return new Response("tampered worker\n", { status: 200 });
      }
      const body = served.get(url);
      return new Response(body ?? "not found", { status: body ? 200 : 404 });
    }) as unknown as typeof fetch;
    const badFileRes = await verifyArtifactManifests(
      [
        {
          kind: "worker",
          url: "https://cdn.takosumi.com/artifacts/v1/worker-manifest.json",
          sha256: sha256(workerManifest),
        },
      ],
      badFileFetch,
    );
    expect(badFileRes.violations.map((v) => v.code)).toEqual([
      "artifact_file_sha256_mismatch",
    ]);
  });
});

describe("catalog conformance — end-to-end orchestrator", () => {
  test("checks only visible listings and skips in_development listings", () =>
    withTempRepo(async (repoDir) => {
      const workerJs = "export default { fetch() {} };\n";
      const workerManifest = JSON.stringify({
        entrypoint: "index.mjs",
        files: [
          {
            path: "index.mjs",
            url: "https://cdn.takosumi.com/starter/index.mjs",
            sha256: sha256(workerJs),
            mediaType: "application/javascript+module",
          },
        ],
      });
      const modDir = join(repoDir, "examples/starter");
      await mkdir(modDir, { recursive: true });
      await writeFile(
        join(modDir, "main.tf"),
        `
locals {
  rev = substr(sha256(var.worker_manifest_sha256), 0, 16)
}
resource "edge_worker_bundle" "app" {
  name = "starter-\${local.rev}"
  lifecycle {
    create_before_destroy = true
  }
}
`,
      );
      await writeFile(
        join(modDir, "variables.tf"),
        makeVariablesTf(
          "https://cdn.takosumi.com/starter/worker-manifest.json",
          sha256(workerManifest),
        ),
      );
      await writeFile(join(modDir, ".terraform.lock.hcl"), "# lock\n");

      const summary = await checkCatalogConformance(
        [
          {
            id: "tako/starter",
            git: "https://github.com/takos-inc/starter.git",
            path: "examples/starter",
            availability: "visible",
          },
          {
            id: "tako/wip-app",
            git: "https://github.com/takos-inc/wip-app.git",
            path: ".",
            availability: "in_development",
          },
        ],
        {
          resolveGitRefs: async () => [
            {
              ref: "refs/tags/v1.0.0",
              commit: "1".repeat(40),
            },
          ],
          checkoutSource: async () => ({
            repoDir,
            cleanup: () => {},
          }),
          fetchImpl: (async (input: RequestInfo | URL) => {
            const url = String(input);
            if (url.endsWith("worker-manifest.json")) {
              return new Response(workerManifest, { status: 200 });
            }
            if (url.endsWith("index.mjs")) {
              return new Response(workerJs, { status: 200 });
            }
            return new Response("not found", { status: 404 });
          }) as unknown as typeof fetch,
        },
      );

      expect(summary.ok).toBe(true);
      expect(summary.checkedCount).toBe(1);
      expect(summary.skippedCount).toBe(1);
      expect(summary.listings[0]?.id).toBe("tako/starter");
      expect(summary.listings[0]?.resolvedRef).toBe("v1.0.0");
      expect(summary.listings[0]?.manifests[0]?.files).toHaveLength(1);
    }));
});
