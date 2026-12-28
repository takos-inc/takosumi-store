import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  auditModuleDirectory,
  checkCatalogConformance,
  checkListingConformance,
  defaultCheckoutSource,
  defaultResolveGitRefs,
  detectMissingExtensionlessHtmlRoutes,
  detectUnguardedAssetsFetch,
  extractEdgeProviderVersion,
  extractHclExecutableCode,
  extractLifecycleBlocks,
  fetchVisibleListingsFromStore,
  isImmutableGitRef,
  mapBounded,
  parseHclAssignments,
  parseLockfileProviders,
  parseLsRemoteOutput,
  parseSafeModulePath,
  selectLatestStableGitTag,
  selectTargetGitRef,
  stripHclComments,
  DEFAULT_REQUIRED_EDGE_PROVIDER_VERSION,
  EDGE_RESOURCE_TO_FORM,
  EDGE_V2_RESOURCE_TO_FORM,
  MAX_EDGE_V2_MANIFEST_FILES,
  MAX_MANIFEST_FILES,
  SUPPORTED_EDGE_1_0_1_FORMS,
  SUPPORTED_EDGE_2_0_0_FORMS,
  SUPPORTED_EDGE_FORMS_BY_VERSION,
  edgeResourceToFormMap,
  isEdgeV2Version,
  maxManifestFilesForEdgeVersion,
  parseHclObjectAttributes,
  resolveHclObjectExpr,
  validateGitRef,
  validateManifestMediaType,
  validatePublicHttpsArtifactUrl,
  validatePublicHttpsGitUrl,
  validatePublicHttpsStoreUrl,
  verifyArtifactManifests,
  type GitRemoteRef,
} from "../scripts/catalog-conformance.ts";
import { parseArgs } from "../scripts/check-catalog-conformance.ts";
import { OFFICIAL_SOURCES } from "../scripts/load-official-listings.ts";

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
    expect(selectLatestStableGitTag(refs)).toEqual({
      ref: "v0.1.14",
      commit: "5555555555555555555555555555555555555555",
    });
  });

  test("latest stable selection ignores higher prerelease tags", () => {
    const refs = parseLsRemoteOutput(`
1111111111111111111111111111111111111111\trefs/tags/v1.9.0
2222222222222222222222222222222222222222\trefs/tags/v2.0.0-rc.1
3333333333333333333333333333333333333333\trefs/tags/v1.10.0
`);
    expect(selectLatestStableGitTag(refs)).toEqual({
      ref: "v1.10.0",
      commit: "3333333333333333333333333333333333333333",
    });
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
  test("requires raw GitHub manifest and artifact URLs to pin an immutable commit", async () => {
    const mutableManifestUrl =
      "https://raw.githubusercontent.com/takos-inc/example/main/deploy/worker-manifest.json";
    let mutableManifestFetched = false;
    const mutableManifest = await verifyArtifactManifests(
      [
        {
          kind: "worker",
          url: mutableManifestUrl,
          sha256: "a".repeat(64),
        },
      ],
      (async () => {
        mutableManifestFetched = true;
        return new Response(null, { status: 200 });
      }) as unknown as typeof fetch,
    );
    expect(mutableManifestFetched).toBe(false);
    expect(mutableManifest.violations).toHaveLength(1);
    expect(mutableManifest.violations[0]?.code).toBe(
      "artifact_manifest_mutable_ref",
    );
    expect(mutableManifest.violations[0]?.message).toContain(
      "40-character Git commit SHA",
    );

    const workerJs =
      "export default { fetch() { return new Response('ok'); } };\n";
    const manifestUrl = `https://raw.githubusercontent.com/takos-inc/example/${"b".repeat(40)}/deploy/worker-manifest.json`;
    const manifestText = JSON.stringify({
      entrypoint: "index.mjs",
      files: [
        {
          path: "index.mjs",
          url: "https://raw.githubusercontent.com/takos-inc/example/main/deploy/index.mjs",
          sha256: sha256(workerJs),
        },
      ],
    });
    const nestedCalls: string[] = [];
    const mutableFile = await verifyArtifactManifests(
      [{ kind: "worker", url: manifestUrl, sha256: sha256(manifestText) }],
      (async (input: RequestInfo | URL) => {
        nestedCalls.push(String(input));
        return new Response(manifestText, { status: 200 });
      }) as unknown as typeof fetch,
    );
    expect(nestedCalls).toEqual([manifestUrl]);
    expect(mutableFile.violations.map((violation) => violation.code)).toEqual([
      "artifact_file_mutable_ref",
    ]);
    expect(mutableFile.violations[0]?.message).toContain(
      "40-character Git commit SHA",
    );
  });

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

describe("catalog conformance — security & HCL regression coverage (P0/P1/P2)", () => {
  test("[P0-1] blocks Git flag injection, non-HTTPS protocols, credentials, and private hosts", async () => {
    const badGitUrls = [
      "--upload-pack=touch /tmp/pwned",
      "-c",
      "file:///etc/passwd",
      "ssh://git@github.com/takos-inc/yurucommu.git",
      "http://github.com/takos-inc/yurucommu.git",
      "https://user:pass@github.com/takos-inc/yurucommu.git",
      "https://github.com/takos-inc/yurucommu.git?foo=1",
      "https://github.com/takos-inc/yurucommu.git#frag",
      "https://localhost/takos-inc/repo.git",
      "https://localhost./takos-inc/repo.git",
      "https://127.0.0.1/takos-inc/repo.git",
      "https://repo.local/takos-inc/repo.git",
      "https://github.com./takos-inc/yurucommu.git",
      "https://github.com:8443/takos-inc/yurucommu.git",
      "https://github.com/takos-inc/repo.git\n",
    ];
    for (const url of badGitUrls) {
      expect(validatePublicHttpsGitUrl(url)).not.toBeNull();
      await expect(defaultResolveGitRefs(url)).rejects.toThrow();
      await expect(
        defaultCheckoutSource(url, "v1.0.0", "1".repeat(40)),
      ).rejects.toThrow();
    }
    expect(
      validatePublicHttpsGitUrl("https://github.com/takos-inc/yurucommu.git"),
    ).toBeNull();

    const badRefs = [
      "--upload-pack=sh",
      "-badref",
      "refs/heads/a..b",
      "refs/heads/a b",
      "refs/heads/a~1",
      "refs/heads/a.lock",
      "refs/heads/a\x00b",
      "",
    ];
    for (const ref of badRefs) {
      expect(validateGitRef(ref)).not.toBeNull();
      await expect(
        defaultCheckoutSource(
          "https://github.com/takos-inc/yurucommu.git",
          ref,
          "1".repeat(40),
        ),
      ).rejects.toThrow();
    }
    expect(validateGitRef("v2.5.3")).toBeNull();
    expect(validateGitRef("HEAD")).toBeNull();
    expect(validateGitRef("refs/tags/v0.1.14")).toBeNull();

    // checkListingConformance rejects malicious git URL and ref before invoking hooks.
    let resolveCalled = false;
    const report = await checkListingConformance(
      {
        id: "evil/flag-injection",
        git: "--upload-pack=id",
        path: "deploy/edge",
        ref: "--all",
      },
      {
        resolveGitRefs: async () => {
          resolveCalled = true;
          return [];
        },
      },
    );
    expect(resolveCalled).toBe(false);
    expect(report.ok).toBe(false);
    expect(report.violations.map((v) => v.code)).toContain("invalid_git_url");
    expect(report.violations.map((v) => v.code)).toContain("invalid_git_ref");
  });

  test("[P0-2] blocks module path traversal and symlink escapes for moduleDir, .tf, lockfile, and .well-known/takosumi.json", () =>
    withTempRepo(async (outerDir) => {
      const repoDir = join(outerDir, "repo");
      const outsideDir = join(outerDir, "outside");
      await mkdir(join(repoDir, "deploy/edge"), { recursive: true });
      await mkdir(outsideDir, { recursive: true });
      await writeFile(
        join(outsideDir, "secret.tf"),
        'output "leak" { value = "x" }\n',
      );
      await writeFile(join(outsideDir, "lock"), "# outside lock\n");
      await writeFile(
        join(outsideDir, "takosumi.json"),
        JSON.stringify({ install: { modules: { "deploy/edge": {} } } }),
      );

      // Path traversal / backslash / NUL / absolute path rejected.
      for (const badPath of [
        "../outside",
        "deploy/../../outside",
        "deploy\\edge",
        "/etc/passwd",
        "deploy/\x00edge",
        "C:deploy/edge",
      ]) {
        expect(parseSafeModulePath(badPath).ok).toBe(false);
        const res = auditModuleDirectory(repoDir, badPath);
        expect(res.violations.map((v) => v.code)).toContain(
          "invalid_module_path",
        );
      }

      // Symlinked moduleDir rejected.
      await symlink(outsideDir, join(repoDir, "linked-mod"));
      const linkedModRes = auditModuleDirectory(repoDir, "linked-mod");
      expect(linkedModRes.violations.map((v) => v.code)).toContain(
        "symlink_not_allowed",
      );

      // Symlinked .tf, .terraform.lock.hcl, and .well-known/takosumi.json rejected.
      const modDir = join(repoDir, "deploy/edge");
      await symlink(join(outsideDir, "secret.tf"), join(modDir, "leak.tf"));
      await symlink(
        join(outsideDir, "lock"),
        join(modDir, ".terraform.lock.hcl"),
      );
      await mkdir(join(repoDir, ".well-known"), { recursive: true });
      await symlink(
        join(outsideDir, "takosumi.json"),
        join(repoDir, ".well-known/takosumi.json"),
      );

      const symAudit = auditModuleDirectory(repoDir, "deploy/edge");
      const symViolations = symAudit.violations.filter(
        (v) => v.code === "symlink_not_allowed",
      );
      expect(symViolations.length).toBeGreaterThanOrEqual(3);
      expect(symAudit.hasLockfile).toBe(false);
      expect(symAudit.hasTakosumiManifest).toBe(false);
      expect(symAudit.tfFileCount).toBe(0);
    }));

  test("[P1-3] blocks trailing-dot SSRF bypass, enforces byte/file caps, rejects duplicate/unsafe paths, and validates --store-url", async () => {
    // Trailing-dot & private/local hostnames rejected.
    for (const badUrl of [
      "https://localhost./artifacts/worker-manifest.json",
      "https://foo.local./artifacts/worker-manifest.json",
      "https://internal./artifacts/worker-manifest.json",
      "https://yurucommu.com./artifacts/worker-manifest.json",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/worker-manifest.json",
    ]) {
      expect(validatePublicHttpsArtifactUrl(badUrl)).not.toBeNull();
    }
    expect(
      validatePublicHttpsArtifactUrl(
        "https://yurucommu.com/artifacts/edge-v1/v2.5.3/worker-manifest.json",
      ),
    ).toBeNull();

    // Oversized manifest (>1 MiB default) rejected via streaming byte cap.
    const bigManifest = new Uint8Array(1024 * 1024 + 64);
    const bigManifestRes = await verifyArtifactManifests(
      [
        {
          kind: "worker",
          url: "https://cdn.takosumi.com/big/worker-manifest.json",
          sha256: sha256(bigManifest),
        },
      ],
      (async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(bigManifest.slice(0, 512 * 1024));
              controller.enqueue(bigManifest.slice(512 * 1024));
              controller.close();
            },
          }),
          { status: 200 },
        )) as unknown as typeof fetch,
    );
    expect(bigManifestRes.violations[0]?.code).toBe(
      "artifact_manifest_unreachable",
    );
    expect(bigManifestRes.violations[0]?.message).toContain("byte limit");

    // >512 files rejected before fetching files.
    let fileFetchCount = 0;
    const manyFilesManifest = JSON.stringify({
      entrypoint: "f0.js",
      files: Array.from({ length: 513 }, (_, idx) => ({
        path: `f${idx}.js`,
        url: `https://cdn.takosumi.com/many/f${idx}.js`,
        sha256: "a".repeat(64),
      })),
    });
    const manyFilesRes = await verifyArtifactManifests(
      [
        {
          kind: "worker",
          url: "https://cdn.takosumi.com/many/worker-manifest.json",
          sha256: sha256(manyFilesManifest),
        },
      ],
      (async (input: RequestInfo | URL) => {
        if (String(input).endsWith("worker-manifest.json")) {
          return new Response(manyFilesManifest, { status: 200 });
        }
        fileFetchCount += 1;
        return new Response("x", { status: 200 });
      }) as unknown as typeof fetch,
    );
    expect(manyFilesRes.violations.map((v) => v.code)).toContain(
      "artifact_manifest_too_many_files",
    );
    expect(fileFetchCount).toBe(0);

    // Duplicate paths, unsafe paths (\, ?, #), and aggregate byte limit enforced.
    const dupAndUnsafeManifest = JSON.stringify({
      entrypoint: "index.mjs",
      files: [
        {
          path: "index.mjs",
          url: "https://cdn.takosumi.com/dup/index.mjs",
          sha256: sha256("a"),
        },
        {
          path: "index.mjs",
          url: "https://cdn.takosumi.com/dup/index.mjs",
          sha256: sha256("a"),
        },
        {
          path: "sub\\evil.js",
          url: "https://cdn.takosumi.com/dup/evil.js",
          sha256: sha256("b"),
        },
        {
          path: "bad?query.js",
          url: "https://cdn.takosumi.com/dup/query.js",
          sha256: sha256("c"),
        },
      ],
    });
    const dupRes = await verifyArtifactManifests(
      [
        {
          kind: "worker",
          url: "https://cdn.takosumi.com/dup/worker-manifest.json",
          sha256: sha256(dupAndUnsafeManifest),
        },
      ],
      (async (input: RequestInfo | URL) => {
        if (String(input).endsWith("worker-manifest.json")) {
          return new Response(dupAndUnsafeManifest, { status: 200 });
        }
        return new Response("a", { status: 200 });
      }) as unknown as typeof fetch,
    );
    const dupCodes = dupRes.violations.map((v) => v.code);
    expect(dupCodes).toContain("artifact_file_duplicate_path");
    expect(
      dupCodes.filter((c) => c === "artifact_file_invalid_path"),
    ).toHaveLength(2);

    // Aggregate byte cap across files in a manifest.
    const chunkA = "x".repeat(600);
    const chunkB = "y".repeat(600);
    const aggManifest = JSON.stringify({
      entrypoint: "a.js",
      files: [
        {
          path: "a.js",
          url: "https://cdn.takosumi.com/agg/a.js",
          sha256: sha256(chunkA),
        },
        {
          path: "b.js",
          url: "https://cdn.takosumi.com/agg/b.js",
          sha256: sha256(chunkB),
        },
      ],
    });
    const aggRes = await verifyArtifactManifests(
      [
        {
          kind: "worker",
          url: "https://cdn.takosumi.com/agg/worker-manifest.json",
          sha256: sha256(aggManifest),
        },
      ],
      (async (input: RequestInfo | URL) => {
        const u = String(input);
        if (u.endsWith("worker-manifest.json"))
          return new Response(aggManifest, { status: 200 });
        if (u.endsWith("a.js")) return new Response(chunkA, { status: 200 });
        return new Response(chunkB, { status: 200 });
      }) as unknown as typeof fetch,
      1,
      { maxAggregateBytes: 1000 },
    );
    expect(aggRes.violations[0]?.code).toBe("artifact_file_unreachable");
    expect(aggRes.violations[0]?.message).toContain("aggregate");

    // --store-url validation, redirect rejection, and bounded page reads.
    expect(
      validatePublicHttpsStoreUrl("http://store.takosumi.com"),
    ).not.toBeNull();
    expect(validatePublicHttpsStoreUrl("https://localhost.")).not.toBeNull();
    expect(
      validatePublicHttpsStoreUrl("https://store.takosumi.com?x=1"),
    ).not.toBeNull();
    expect(
      validatePublicHttpsStoreUrl("https://store.takosumi.com"),
    ).toBeNull();

    await expect(
      fetchVisibleListingsFromStore("http://127.0.0.1:8787"),
    ).rejects.toThrow();
    await expect(
      fetchVisibleListingsFromStore(
        "https://store.takosumi.com",
        (async () =>
          new Response(null, {
            status: 302,
            headers: { location: "https://evil.example/" },
          })) as unknown as typeof fetch,
      ),
    ).rejects.toThrow(/without redirects/u);
    await expect(
      fetchVisibleListingsFromStore(
        "https://store.takosumi.com",
        (async () =>
          new Response("x".repeat(2048), {
            status: 200,
          })) as unknown as typeof fetch,
        { maxPageBytes: 512 },
      ),
    ).rejects.toThrow(/byte limit/u);
  });

  test('[P1-4 + P2] handles nested ${"https://"}, $$ escapes, heredocs, block-scoped lifecycle/output/variable parsing, and SHA-256 variable slicing', () =>
    withTempRepo(async (repoDir) => {
      // 1. Nested quoted string inside ${...} containing "https://" must NOT truncate as comment!
      const nestedUrlHcl = `
locals {
  host = "\${replace(var.app_url, "https://", "")}" # trailing comment
  escaped = "$\${timestamp()}"
}
`;
      const stripped = stripHclComments(nestedUrlHcl);
      expect(stripped).toContain('replace(var.app_url, "https://", "")');
      expect(stripped).not.toContain("trailing comment");

      const execOnly = extractHclExecutableCode(`
        a = "\${replace(var.app_url, "https://", "")}"
        b = "$\${timestamp()}"
        b2 = "$$\${timestamp()}"
        c = <<EOF
literal timestamp() and $\${uuid()} are not executed
EOF
        d = <<-INDENT
          real \${plantimestamp()} inside indented heredoc IS executed
        INDENT
      `);
      expect(execOnly).toContain("replace(var.app_url");
      expect(execOnly).not.toMatch(/\btimestamp\s*\(/u);
      expect(execOnly).not.toMatch(/\buuid\s*\(/u);
      expect(execOnly).toMatch(/\bplantimestamp\s*\(/u);

      // 2. Fake lifecycle inside string, heredoc, or nested spec block MUST NOT satisfy CBD!
      const fakeCbdResourceBody = `
        name = "bundle-\${substr(var.worker_manifest_sha256, 0, 16)}"
        note = "lifecycle {\\n  create_before_destroy = true\\n}"
        doc  = <<EOF
lifecycle {
  create_before_destroy = true
}
EOF
        spec {
          lifecycle {
            create_before_destroy = true
          }
        }
      `;
      expect(extractLifecycleBlocks(fakeCbdResourceBody)).toEqual([]);

      // Top-level assignments ignore nested validation blocks and heredocs.
      const varAttrs = parseHclAssignments(`
        description = <<EOF
default = "https://evil.example/fake.json"
EOF
        default = "https://yurucommu.com/artifacts/edge-v1/v2.5.3/worker-manifest.json"
        validation {
          condition     = length(var.worker_manifest_url) > 0
          error_message = "default = \\"bad\\""
        }
      `);
      expect(varAttrs.get("default")).toBe(
        '"https://yurucommu.com/artifacts/edge-v1/v2.5.3/worker-manifest.json"',
      );

      // 3. End-to-end module audit: fake CBD fails, while valid direct CBD +
      //    substr(var.worker_manifest_sha256, 0, 16) + $$ escape + nested "https://" +
      //    non-sensitive output with "sensitive = true" in description PASSES!
      const goodMod = join(repoDir, "deploy/good");
      await mkdir(goodMod, { recursive: true });
      await mkdir(join(repoDir, ".well-known"), { recursive: true });
      await writeFile(join(goodMod, ".terraform.lock.hcl"), "# lock\n");
      await writeFile(
        join(goodMod, "main.tf"),
        `
locals {
  clean_host  = "\${replace(var.app_url, "https://", "")}"
  literal_tpl = "$\${timestamp()}"
  doc = <<-DOC
    Not a call: uuid() or $\${plantimestamp()}
    Balanced or unbalanced } inside heredoc is fine
  DOC
}

resource "edge_worker_bundle" "app" {
  name = "app-\${substr(var.worker_manifest_sha256, 0, 16)}"
  lifecycle {
    create_before_destroy = true
  }
}

output "launch_url" {
  description = "Plain output (do not set sensitive = true here)"
  value       = "https://app.example.com/"
  precondition {
    condition     = true
    error_message = "ephemeral = true"
  }
}
`,
      );
      await writeFile(
        join(goodMod, "variables.tf"),
        `
variable "app_url" {
  type    = string
  default = "https://app.example.com"
}
variable "worker_manifest_url" {
  type        = string
  description = <<EOF
default = "https://evil.example/ignored.json"
EOF
  default     = "https://cdn.takosumi.com/v1/worker-manifest.json"
  validation {
    condition     = var.worker_manifest_url != ""
    error_message = "required"
  }
}
variable "worker_manifest_sha256" {
  type    = string
  default = "${"a".repeat(64)}"
}
`,
      );
      await writeFile(
        join(repoDir, ".well-known/takosumi.json"),
        JSON.stringify({
          install: {
            modules: {
              "deploy/good": {
                requires: [
                  { kind: "identity.oidc", originOutput: "launch_url" },
                ],
              },
            },
          },
        }),
      );

      const goodAudit = auditModuleDirectory(repoDir, "deploy/good");
      expect(goodAudit.violations).toEqual([]);
      expect(goodAudit.artifactPins).toEqual([
        {
          kind: "worker",
          url: "https://cdn.takosumi.com/v1/worker-manifest.json",
          sha256: "a".repeat(64),
        },
      ]);

      // 4. Module attempting to spoof CBD inside heredoc / string / nested spec FAILS!
      const spoofMod = join(repoDir, "deploy/spoof");
      await mkdir(spoofMod, { recursive: true });
      await writeFile(join(spoofMod, ".terraform.lock.hcl"), "# lock\n");
      await writeFile(
        join(spoofMod, "main.tf"),
        `
resource "edge_worker_bundle" "app" {
  ${fakeCbdResourceBody}
}
variable "worker_manifest_url" {
  default = "https://cdn.takosumi.com/v1/worker-manifest.json"
}
variable "worker_manifest_sha256" {
  default = "${"a".repeat(64)}"
}
`,
      );
      const spoofAudit = auditModuleDirectory(repoDir, "deploy/spoof");
      expect(spoofAudit.violations.map((v) => v.code)).toContain(
        "missing_create_before_destroy",
      );
    }));
});

describe("catalog conformance — static-only WorkerVersion & edge_static_asset_bundle", () => {
  test("passes a static-only WorkerVersion module (handlers = [], no edge_worker_bundle, no worker_manifest_*) end-to-end", () =>
    withTempRepo(async (repoDir) => {
      const indexHtml = "<!doctype html><html><body>Hello</body></html>\n";
      const appJs = "console.log('static');\n";
      const assetsManifest = JSON.stringify({
        files: [
          {
            path: "index.html",
            url: "https://cdn.takosumi.com/static-app/v1/index.html",
            sha256: sha256(indexHtml),
            mediaType: "text/html; charset=utf-8",
          },
          {
            path: "assets/app.js",
            url: "https://cdn.takosumi.com/static-app/v1/assets/app.js",
            sha256: sha256(appJs),
            mediaType: "application/javascript",
          },
        ],
      });
      const assetsManifestSha = sha256(assetsManifest);
      const modDir = join(repoDir, "deploy/takoform-edge-v1");
      await mkdir(modDir, { recursive: true });
      await mkdir(join(repoDir, ".well-known"), { recursive: true });
      await writeFile(join(modDir, ".terraform.lock.hcl"), "# lock\n");
      await writeFile(
        join(modDir, "main.tf"),
        `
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
  spec = {
    artifact = local.assets_artifact
  }
  lifecycle {
    create_before_destroy = true
  }
}

resource "edge_worker_version" "app" {
  name = "\${var.project_name}-v-\${local.version_rev}"
  spec = {
    worker = {
      resource_uid = edge_module_worker.app.id
    }
    handlers = []
    assets = {
      bundle = {
        resource_uid = edge_static_asset_bundle.assets.id
      }
      run_worker_first   = false
      not_found_handling = "single_page_application"
    }
  }
  lifecycle {
    create_before_destroy = true
  }
}
`,
      );
      await writeFile(
        join(modDir, "variables.tf"),
        `
variable "project_name" {
  type    = string
  default = "static-app"
}
variable "assets_manifest_url" {
  type    = string
  default = "https://cdn.takosumi.com/static-app/v1/assets-manifest.json"
}
variable "assets_manifest_sha256" {
  type    = string
  default = "${assetsManifestSha}"
}
`,
      );
      await writeFile(join(modDir, "outputs.tf"), VALID_OUTPUTS_TF);
      await writeFile(
        join(repoDir, ".well-known/takosumi.json"),
        JSON.stringify({
          install: {
            modules: {
              "deploy/takoform-edge-v1": {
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

      const audit = auditModuleDirectory(repoDir, "deploy/takoform-edge-v1");
      expect(audit.violations).toEqual([]);
      expect(audit.rotatableResources).toEqual([
        "edge_static_asset_bundle.assets",
        "edge_worker_version.app",
      ]);
      expect(audit.artifactPins).toEqual([
        {
          kind: "assets",
          url: "https://cdn.takosumi.com/static-app/v1/assets-manifest.json",
          sha256: assetsManifestSha,
        },
      ]);

      const served = new Map<string, string>([
        [
          "https://cdn.takosumi.com/static-app/v1/assets-manifest.json",
          assetsManifest,
        ],
        ["https://cdn.takosumi.com/static-app/v1/index.html", indexHtml],
        ["https://cdn.takosumi.com/static-app/v1/assets/app.js", appJs],
      ]);

      const summary = await checkCatalogConformance(
        [
          {
            id: "tako/static-app",
            git: "https://github.com/takos-inc/static-app.git",
            path: "deploy/takoform-edge-v1",
            availability: "visible",
          },
        ],
        {
          resolveGitRefs: async () => [
            { ref: "refs/tags/v1.1.0", commit: "2".repeat(40) },
          ],
          checkoutSource: async () => ({ repoDir, cleanup: () => {} }),
          fetchImpl: (async (input: RequestInfo | URL) => {
            const body = served.get(String(input));
            return new Response(body ?? "not found", {
              status: body ? 200 : 404,
            });
          }) as unknown as typeof fetch,
        },
      );

      expect(summary.ok).toBe(true);
      expect(summary.checkedCount).toBe(1);
      expect(summary.listings[0]?.manifests).toHaveLength(1);
      expect(summary.listings[0]?.manifests[0]?.kind).toBe("assets");
      expect(summary.listings[0]?.manifests[0]?.files).toHaveLength(2);
      expect(summary.listings[0]?.manifests[0]?.files[0]?.mediaType).toBe(
        "text/html; charset=utf-8",
      );
    }));

  test("flags missing or incomplete assets_manifest_* defaults and non-rotatable edge_static_asset_bundle", () =>
    withTempRepo(async (repoDir) => {
      const missingMod = join(repoDir, "deploy/missing-assets");
      await mkdir(missingMod, { recursive: true });
      await writeFile(join(missingMod, ".terraform.lock.hcl"), "# lock\n");
      await writeFile(
        join(missingMod, "main.tf"),
        `
resource "edge_static_asset_bundle" "assets" {
  name = "static-unhashed"
}
`,
      );

      const missingAudit = auditModuleDirectory(
        repoDir,
        "deploy/missing-assets",
      );
      const missingCodes = missingAudit.violations.map((v) => v.code);
      expect(missingCodes).toContain("missing_create_before_destroy");
      expect(missingCodes).toContain("non_content_addressed_name");
      expect(missingCodes).toContain("missing_assets_manifest_defaults");
      expect(missingCodes).not.toContain("missing_worker_manifest_defaults");

      const incompleteMod = join(repoDir, "deploy/incomplete-assets");
      await mkdir(incompleteMod, { recursive: true });
      await writeFile(join(incompleteMod, ".terraform.lock.hcl"), "# lock\n");
      await writeFile(
        join(incompleteMod, "variables.tf"),
        `
variable "assets_manifest_url" {
  default = "https://cdn.takosumi.com/only-url/assets-manifest.json"
}
`,
      );

      const incompleteAudit = auditModuleDirectory(
        repoDir,
        "deploy/incomplete-assets",
      );
      expect(incompleteAudit.violations.map((v) => v.code)).toContain(
        "incomplete_assets_manifest_defaults",
      );
    }));

  test("validates assets manifest mediaType strictly and retries transient 429/503 responses without retrying 302", async () => {
    expect(validateManifestMediaType("text/html; charset=utf-8")).toBeNull();
    expect(validateManifestMediaType("image/svg+xml")).toBeNull();
    expect(validateManifestMediaType("application/wasm")).toBeNull();
    expect(validateManifestMediaType("")).not.toBeNull();
    expect(validateManifestMediaType("not-a-mime")).not.toBeNull();
    expect(
      validateManifestMediaType("text/html\nX-Injected: 1"),
    ).not.toBeNull();
    expect(validateManifestMediaType(undefined)).not.toBeNull();

    const body = "hello";
    const missingMediaTypeManifest = JSON.stringify({
      files: [
        {
          path: "index.html",
          url: "https://cdn.takosumi.com/bad-mt/index.html",
          sha256: sha256(body),
        },
        {
          path: "bad.bin",
          url: "https://cdn.takosumi.com/bad-mt/bad.bin",
          sha256: sha256(body),
          mediaType: "invalid-media-type",
        },
      ],
    });
    let fileFetchCount = 0;
    const badMtRes = await verifyArtifactManifests(
      [
        {
          kind: "assets",
          url: "https://cdn.takosumi.com/bad-mt/assets-manifest.json",
          sha256: sha256(missingMediaTypeManifest),
        },
      ],
      (async (input: RequestInfo | URL) => {
        if (String(input).endsWith("assets-manifest.json")) {
          return new Response(missingMediaTypeManifest, { status: 200 });
        }
        fileFetchCount += 1;
        return new Response(body, { status: 200 });
      }) as unknown as typeof fetch,
      4,
      { retryDelayMs: 0 },
    );
    expect(badMtRes.violations.map((v) => v.code)).toEqual([
      "artifact_file_invalid_media_type",
      "artifact_file_invalid_media_type",
    ]);
    expect(fileFetchCount).toBe(0);

    // Transient 503 followed by 200 succeeds; aggregate byte budget stays exact on mid-stream error.
    const validManifest = JSON.stringify({
      files: [
        {
          path: "a.txt",
          url: "https://cdn.takosumi.com/retry/a.txt",
          sha256: sha256(body),
          mediaType: "text/plain",
        },
      ],
    });
    let fileAttempts = 0;
    const retryRes = await verifyArtifactManifests(
      [
        {
          kind: "assets",
          url: "https://cdn.takosumi.com/retry/assets-manifest.json",
          sha256: sha256(validManifest),
        },
      ],
      (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("assets-manifest.json")) {
          return new Response(validManifest, { status: 200 });
        }
        fileAttempts += 1;
        if (fileAttempts === 1) {
          return new Response("rate limited", {
            status: 429,
            headers: { "retry-after": "0" },
          });
        }
        if (fileAttempts === 2) {
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode("he"));
                controller.error(new Error("simulated reset"));
              },
            }),
            { status: 200 },
          );
        }
        return new Response(body, { status: 200 });
      }) as unknown as typeof fetch,
      1,
      { maxAggregateBytes: body.length, maxRetries: 2, retryDelayMs: 0 },
    );
    expect(retryRes.violations).toEqual([]);
    expect(fileAttempts).toBe(3);
    expect(retryRes.manifests[0]?.files[0]?.bytes).toBe(body.length);

    // 302 redirects are NEVER retried.
    let redirectAttempts = 0;
    const noRetryRedirect = await verifyArtifactManifests(
      [
        {
          kind: "assets",
          url: "https://cdn.takosumi.com/redir/assets-manifest.json",
          sha256: sha256(validManifest),
        },
      ],
      (async () => {
        redirectAttempts += 1;
        return new Response(null, {
          status: 302,
          headers: { location: "https://other.example/x" },
        });
      }) as unknown as typeof fetch,
      1,
      { maxRetries: 2, retryDelayMs: 0 },
    );
    expect(redirectAttempts).toBe(1);
    expect(noRetryRedirect.violations.map((v) => v.code)).toEqual([
      "artifact_manifest_unreachable",
    ]);
  });
});

describe("catalog conformance — 45-app Edge 1.0.1 provider, Form inventory, child modules, and runtime guards", () => {
  test("parses takos-inc/edge version from .terraform.lock.hcl and enforces expectedEdgeProviderVersion", () =>
    withTempRepo(async (repoDir) => {
      const modDir = join(repoDir, "deploy/takoform-edge-v1");
      await mkdir(modDir, { recursive: true });
      await writeFile(join(modDir, "main.tf"), VALID_EDGE_MAIN_TF);
      await writeFile(
        join(modDir, "variables.tf"),
        makeVariablesTf(
          "https://cdn.takosumi.com/w/worker-manifest.json",
          "a".repeat(64),
          "https://cdn.takosumi.com/w/schema-manifest.json",
          "b".repeat(64),
        ),
      );
      const lock101 = `
provider "registry.opentofu.org/hashicorp/random" {
  version = "3.9.0"
}
provider "registry.opentofu.org/takos-inc/edge" {
  version     = "1.0.1"
  constraints = "~> 1.0"
}
`;
      await writeFile(join(modDir, ".terraform.lock.hcl"), lock101);
      const providers = parseLockfileProviders(lock101);
      expect(providers.get("registry.opentofu.org/takos-inc/edge")).toBe(
        "1.0.1",
      );
      expect(extractEdgeProviderVersion(lock101)).toBe("1.0.1");

      const okAudit = auditModuleDirectory(repoDir, "deploy/takoform-edge-v1", {
        expectedEdgeProviderVersion: "1.0.1",
        allowedForms: SUPPORTED_EDGE_1_0_1_FORMS,
      });
      expect(okAudit.violations).toEqual([]);
      expect(okAudit.edgeProviderVersion).toBe("1.0.1");
      expect(okAudit.declaredForms).toEqual([
        "SQLiteMigrationApplication/1.0.0",
        "SQLiteMigrationSet/1.0.0",
        "WorkerBundle/1.0.0",
        "WorkerVersion/1.0.0",
      ]);

      // Version drift (1.1.0 vs 1.0.1) fails closed.
      await writeFile(
        join(modDir, ".terraform.lock.hcl"),
        lock101.replace('"1.0.1"', '"1.1.0"'),
      );
      const driftAudit = auditModuleDirectory(
        repoDir,
        "deploy/takoform-edge-v1",
        {
          expectedEdgeProviderVersion: "1.0.1",
        },
      );
      expect(driftAudit.edgeProviderVersion).toBe("1.1.0");
      expect(driftAudit.violations.map((v) => v.code)).toContain(
        "edge_provider_version_mismatch",
      );

      // Missing takos-inc/edge pin fails closed.
      await writeFile(
        join(modDir, ".terraform.lock.hcl"),
        'provider "registry.opentofu.org/hashicorp/random" {\n  version = "3.9.0"\n}\n',
      );
      const missingPinAudit = auditModuleDirectory(
        repoDir,
        "deploy/takoform-edge-v1",
        {
          expectedEdgeProviderVersion: "1.0.1",
        },
      );
      expect(missingPinAudit.edgeProviderVersion).toBeNull();
      expect(missingPinAudit.violations.map((v) => v.code)).toContain(
        "missing_edge_provider_pin",
      );
    }));

  test("audits local relative child modules, detects unsupported Edge Forms, and blocks child path traversal", () =>
    withTempRepo(async (repoDir) => {
      const modDir = join(repoDir, "deploy/takoform-edge-v1");
      const childDir = join(modDir, "modules/edge-sqlite-app");
      await mkdir(childDir, { recursive: true });
      await writeFile(
        join(modDir, "main.tf"),
        `
module "app" {
  source = "./modules/edge-sqlite-app"
}
`,
      );
      await writeFile(
        join(modDir, "variables.tf"),
        makeVariablesTf(
          "https://cdn.takosumi.com/child/worker-manifest.json",
          "a".repeat(64),
          "https://cdn.takosumi.com/child/schema-manifest.json",
          "b".repeat(64),
        ),
      );
      await writeFile(
        join(modDir, ".terraform.lock.hcl"),
        'provider "registry.opentofu.org/takos-inc/edge" {\n  version = "1.0.1"\n}\n',
      );
      await writeFile(
        join(childDir, "main.tf"),
        `
${VALID_EDGE_MAIN_TF}
resource "edge_sqlite_database" "db" {
  name = "demo-db"
}
resource "edge_container" "runner" {
  count = 0
  name  = "demo-runner"
}
`,
      );

      const audit = auditModuleDirectory(repoDir, "deploy/takoform-edge-v1", {
        expectedEdgeProviderVersion: "1.0.1",
        allowedForms: SUPPORTED_EDGE_1_0_1_FORMS,
      });
      expect(audit.declaredForms).toContain("SQLiteDatabase/1.0.0");
      expect(audit.declaredForms).toContain("Container/1.0.0");
      expect(audit.rotatableResources).toContain(
        "module.app.edge_worker_bundle.app",
      );
      expect(audit.violations.map((v) => v.code)).toEqual([
        "unsupported_edge_form",
      ]);

      // Child module path escaping repo root is refused.
      await writeFile(
        join(modDir, "main.tf"),
        `module "escape" {\n  source = "../../../../outside"\n}\n`,
      );
      const escapeAudit = auditModuleDirectory(
        repoDir,
        "deploy/takoform-edge-v1",
      );
      expect(escapeAudit.violations.map((v) => v.code)).toContain(
        "invalid_module_path",
      );
    }));

  test("detects unguarded ASSETS.fetch (Homer) while allowing guarded patterns (Yurucommu/Dashy)", async () => {
    expect(
      detectUnguardedAssetsFetch(
        `export default { async fetch(request, env) { if (url.pathname === "/config") return new Response("ok"); return env.ASSETS.fetch(request); } };`,
      ),
    ).toHaveLength(1);
    expect(
      detectUnguardedAssetsFetch(
        `export default { async fetch(request, env) { return env.ASSETS ? env.ASSETS.fetch(request) : new Response(null, { status: 404 }); } };`,
      ),
    ).toEqual([]);
    expect(
      detectUnguardedAssetsFetch(
        `export default { async fetch(request, env) { return env.ASSETS?.fetch(request) ?? new Response(null, { status: 404 }); } };`,
      ),
    ).toEqual([]);
    expect(
      detectUnguardedAssetsFetch(
        `function mount(app) { app.all("*", async (c) => { if (c.env.ASSETS) { const res = await c.env.ASSETS.fetch(c.req.raw); if (res.status === 404) { return c.env.ASSETS.fetch(new Request(indexUrl)); } } }); }`,
      ),
    ).toEqual([]);
    expect(
      detectUnguardedAssetsFetch(
        `export default { fetch(req, env) { if (!env.ASSETS) return new Response(null, { status: 404 }); return env.ASSETS.fetch(req); } };`,
      ),
    ).toEqual([]);
    // Minified braceless `if(r.env.ASSETS)return r.env.ASSETS.fetch(...)` (Vyline pattern) is guarded.
    expect(
      detectUnguardedAssetsFetch(
        `e.all("*",async(r)=>{if(r.env.ASSETS)return r.env.ASSETS.fetch(r.req.raw);return r.text("Not Found",404)})`,
      ),
    ).toEqual([]);

    const badWorker =
      "export default { fetch(req, env) { return env.ASSETS.fetch(req); } };\n";
    const manifest = JSON.stringify({
      entrypoint: "index.mjs",
      files: [
        {
          path: "index.mjs",
          url: "https://cdn.takosumi.com/homer/index.mjs",
          sha256: sha256(badWorker),
          mediaType: "application/javascript+module",
        },
      ],
    });
    const res = await verifyArtifactManifests(
      [
        {
          kind: "worker",
          url: "https://cdn.takosumi.com/homer/worker-manifest.json",
          sha256: sha256(manifest),
        },
      ],
      (async (input: RequestInfo | URL) =>
        new Response(
          String(input).endsWith("index.mjs") ? badWorker : manifest,
          { status: 200 },
        )) as unknown as typeof fetch,
      4,
      {},
      { checkWorkerAssetsGuard: true },
    );
    expect(res.violations.map((v) => v.code)).toEqual([
      "unguarded_assets_binding_call",
    ]);
  });

  test("detects missing extensionless HTML routes linked from index.html (JSON Crack) without false positives", async () => {
    const indexHtml = `<html><body><a href="/editor">Editor</a><a href="/docs">Docs</a></body></html>`;
    const missing = detectMissingExtensionlessHtmlRoutes(
      ["index.html", "editor.html", "docs.html", "404.html"],
      indexHtml,
    );
    expect(missing.brokenCleanRoutes).toEqual(["docs", "editor"]);

    const fixed = detectMissingExtensionlessHtmlRoutes(
      ["index.html", "editor.html", "editor", "docs.html", "docs"],
      indexHtml,
    );
    expect(fixed.brokenCleanRoutes).toEqual([]);

    // Explicitly .html-linked pages (e.g. PDF.js web/viewer.html) do NOT trigger.
    const dotHtmlLinked = detectMissingExtensionlessHtmlRoutes(
      ["index.html", "web/viewer.html"],
      `<html><body><a href="web/viewer.html">Viewer</a></body></html>`,
    );
    expect(dotHtmlLinked.brokenCleanRoutes).toEqual([]);

    const editorHtml = "<html><body>editor</body></html>";
    const assetsManifest = JSON.stringify({
      files: [
        {
          path: "index.html",
          url: "https://cdn.takosumi.com/jc/index.html",
          sha256: sha256(indexHtml),
          mediaType: "text/html",
        },
        {
          path: "editor.html",
          url: "https://cdn.takosumi.com/jc/editor.html",
          sha256: sha256(editorHtml),
          mediaType: "text/html",
        },
      ],
    });
    const res = await verifyArtifactManifests(
      [
        {
          kind: "assets",
          url: "https://cdn.takosumi.com/jc/assets-manifest.json",
          sha256: sha256(assetsManifest),
        },
      ],
      (async (input: RequestInfo | URL) => {
        const u = String(input);
        if (u.endsWith("assets-manifest.json")) {
          return new Response(assetsManifest, { status: 200 });
        }
        if (u.endsWith("index.html")) {
          return new Response(indexHtml, { status: 200 });
        }
        return new Response(editorHtml, { status: 200 });
      }) as unknown as typeof fetch,
      4,
      {},
      {
        checkStaticHtmlRoutes: true,
        isStaticOnly: true,
        notFoundHandling: "single_page_application",
      },
    );
    expect(res.violations.map((v) => v.code)).toEqual([
      "missing_extensionless_html_route",
    ]);
  });

  test("OFFICIAL_SOURCES covers 45 visible listings + 1 in_development and CLI parseArgs fails closed", () => {
    const visible = OFFICIAL_SOURCES.filter(
      (s) => s.availability === "visible",
    );
    const inDev = OFFICIAL_SOURCES.filter(
      (s) => s.availability === "in_development",
    );
    expect(visible).toHaveLength(45);
    expect(inDev.map((s) => `${s.scope}/${s.slug}`)).toEqual([
      "tako/takos-computer",
    ]);

    expect(parseArgs([])).toEqual({
      storeUrl: null,
      listingFilter: null,
      json: false,
      includeInDevelopment: false,
      requireImmutableRef: false,
      concurrency: 4,
      edgeVersion: "2.0.0",
    });
    expect(
      parseArgs([
        "--store-url=https://store.takosumi.com",
        "--concurrency",
        "6",
        "--edge-version=1.0.1",
        "--include-in-development",
        "--require-immutable-ref",
        "--listing",
        "tako/yurucommu",
        "--json",
      ]),
    ).toEqual({
      storeUrl: "https://store.takosumi.com",
      listingFilter: "tako/yurucommu",
      json: true,
      includeInDevelopment: true,
      requireImmutableRef: true,
      concurrency: 6,
      edgeVersion: "1.0.1",
    });
    expect(parseArgs(["--edge-version=2.0.0"])).toEqual({
      storeUrl: null,
      listingFilter: null,
      json: false,
      includeInDevelopment: false,
      requireImmutableRef: false,
      concurrency: 4,
      edgeVersion: "2.0.0",
    });
    expect(parseArgs(["--edge-version", "2.0.0"])).toEqual({
      storeUrl: null,
      listingFilter: null,
      json: false,
      includeInDevelopment: false,
      requireImmutableRef: false,
      concurrency: 4,
      edgeVersion: "2.0.0",
    });
    for (const badArgv of [
      ["--unknown"],
      ["--concurrency", "0"],
      ["--concurrency", "01"],
      ["--concurrency=04"],
      ["--concurrency", "17"],
      ["--concurrency", "abc"],
      ["--edge-version", "1.0"],
      ["--edge-version", ""],
      ["--edge-version", "1.1.0"],
      ["--edge-version=3.0.0"],
      ["--edge-version=toString"],
      ["--listing"],
      ["--listing", "--json"],
      ["--listing="],
      ["--listing=   "],
      ["--listing=--json"],
      ["--listing= tako/yurucommu"],
      ["--store-url"],
      ["--store-url", "--json"],
      ["--store-url="],
      ["--store-url=   "],
      ["--store-url=--json"],
      ["--store-url= https://store.takosumi.com"],
      ["--store-url=http://store.takosumi.com"],
      ["--store-url", "https://localhost"],
      ["--store-url=https://127.0.0.1"],
    ]) {
      expect(() => parseArgs(badArgv)).toThrow();
    }
  });

  test("detects child module cycles, deduplicates non-cyclic diamonds, and fails closed on depth overflow", () =>
    withTempRepo(async (repoDir) => {
      // 1. True cycle: root -> ./modules/a -> ../b -> ../a
      const cycleRoot = join(repoDir, "deploy/cycle");
      const modA = join(cycleRoot, "modules/a");
      const modB = join(cycleRoot, "modules/b");
      await mkdir(modA, { recursive: true });
      await mkdir(modB, { recursive: true });
      await writeFile(
        join(cycleRoot, ".terraform.lock.hcl"),
        'provider "registry.opentofu.org/takos-inc/edge" {\n  version = "1.0.1"\n}\n',
      );
      await writeFile(
        join(cycleRoot, "main.tf"),
        `module "a" {\n  source = "./modules/a"\n}\n`,
      );
      await writeFile(
        join(modA, "main.tf"),
        `module "b" {\n  source = "../b"\n}\n`,
      );
      await writeFile(
        join(modB, "main.tf"),
        `module "a_again" {\n  source = "../a"\n}\n`,
      );
      const cycleAudit = auditModuleDirectory(repoDir, "deploy/cycle", {
        expectedEdgeProviderVersion: "1.0.1",
      });
      expect(cycleAudit.violations.map((v) => v.code)).toContain(
        "child_module_cycle",
      );

      // 2. Non-cyclic diamond: root -> a -> shared AND root -> b -> shared (no false cycle, deduplicated)
      const diamondRoot = join(repoDir, "deploy/diamond");
      const dA = join(diamondRoot, "modules/a");
      const dB = join(diamondRoot, "modules/b");
      const dShared = join(diamondRoot, "modules/shared");
      await mkdir(dA, { recursive: true });
      await mkdir(dB, { recursive: true });
      await mkdir(dShared, { recursive: true });
      await writeFile(
        join(diamondRoot, ".terraform.lock.hcl"),
        'provider "registry.opentofu.org/takos-inc/edge" {\n  version = "1.0.1"\n}\n',
      );
      await writeFile(
        join(diamondRoot, "main.tf"),
        `module "a" {\n  source = "./modules/a"\n}\nmodule "b" {\n  source = "./modules/b"\n}\n`,
      );
      await writeFile(
        join(dA, "main.tf"),
        `module "s" {\n  source = "../shared"\n}\n`,
      );
      await writeFile(
        join(dB, "main.tf"),
        `module "s" {\n  source = "../shared"\n}\n`,
      );
      await writeFile(
        join(dShared, "main.tf"),
        `resource "edge_sqlite_database" "db" {\n  name = "shared-db"\n}\n`,
      );
      const diamondAudit = auditModuleDirectory(repoDir, "deploy/diamond", {
        expectedEdgeProviderVersion: "1.0.1",
        allowedForms: SUPPORTED_EDGE_1_0_1_FORMS,
      });
      expect(diamondAudit.violations).toEqual([]);
      expect(diamondAudit.declaredForms).toEqual(["SQLiteDatabase/1.0.0"]);

      // 3. Depth > MAX_CHILD_MODULE_DEPTH (4) fails closed with child_module_depth_exceeded
      const deepRoot = join(repoDir, "deploy/deep");
      let curr = deepRoot;
      for (let d = 0; d <= 5; d += 1) {
        await mkdir(curr, { recursive: true });
        if (d === 0) {
          await writeFile(
            join(curr, ".terraform.lock.hcl"),
            'provider "registry.opentofu.org/takos-inc/edge" {\n  version = "1.0.1"\n}\n',
          );
        }
        if (d < 5) {
          await writeFile(
            join(curr, "main.tf"),
            `module "n${d + 1}" {\n  source = "./n${d + 1}"\n}\n`,
          );
          curr = join(curr, `n${d + 1}`);
        } else {
          await writeFile(
            join(curr, "main.tf"),
            `resource "edge_container" "hidden" {\n  name = "hidden"\n}\n`,
          );
        }
      }
      const deepAudit = auditModuleDirectory(repoDir, "deploy/deep", {
        expectedEdgeProviderVersion: "1.0.1",
      });
      expect(deepAudit.violations.map((v) => v.code)).toContain(
        "child_module_depth_exceeded",
      );
    }));

  test("strictly validates .terraform.lock.hcl and contains malformed lockfiles per listing", () =>
    withTempRepo(async (repoDir) => {
      // Valid lockfile with comments, constraints, and hashes
      const validLock = `
# OpenTofu lockfile
// line comment
/* block
   comment */
provider "registry.opentofu.org/takos-inc/edge" {
  version     = "1.0.1"
  constraints = "~> 1.0"
  hashes = [
    "h1:abc123=",
    "zh:0123456789abcdef",
  ]
}
`;
      expect(
        parseLockfileProviders(validLock).get(
          "registry.opentofu.org/takos-inc/edge",
        ),
      ).toBe("1.0.1");

      // Invalid lockfile shapes must throw in parseLockfileProviders
      const malformedLockfiles = [
        // Unknown top-level block
        'resource "edge_module_worker" "app" {\n  name = "x"\n}\n',
        // Top-level attribute
        'version = "1.0.1"\n',
        // Missing label
        'provider {\n  version = "1.0.1"\n}\n',
        // Extra label
        'provider "registry.opentofu.org/takos-inc/edge" "extra" {\n  version = "1.0.1"\n}\n',
        // Unquoted label
        'provider edge {\n  version = "1.0.1"\n}\n',
        // Stray trailing garbage on attribute line
        'provider "registry.opentofu.org/takos-inc/edge" {\n  version = "1.0.1" junk\n}\n',
        // Unknown attribute / nested block
        'provider "registry.opentofu.org/takos-inc/edge" {\n  version = "1.0.1"\n  nested {}\n}\n',
        // Non-string version
        'provider "registry.opentofu.org/takos-inc/edge" {\n  version = 101\n}\n',
        // Interpolated version
        'provider "registry.opentofu.org/takos-inc/edge" {\n  version = "${var.v}"\n}\n',
        // Non-SemVer version
        'provider "registry.opentofu.org/takos-inc/edge" {\n  version = "v1.0.1"\n}\n',
        'provider "registry.opentofu.org/takos-inc/edge" {\n  version = "1.0"\n}\n',
        // Missing version
        'provider "registry.opentofu.org/takos-inc/edge" {\n  constraints = "~> 1.0"\n}\n',
        // Unterminated block comment
        '/* unclosed\nprovider "registry.opentofu.org/takos-inc/edge" { version = "1.0.1" }\n',
        // Duplicate provider address (case-insensitive)
        'provider "registry.opentofu.org/takos-inc/edge" {\n  version = "1.0.1"\n}\nprovider "REGISTRY.OPENTOFU.ORG/takos-inc/edge" {\n  version = "1.0.1"\n}\n',
        // Multiple takos-inc/edge entries across registries
        'provider "registry.opentofu.org/takos-inc/edge" {\n  version = "1.0.1"\n}\nprovider "registry.terraform.io/takos-inc/edge" {\n  version = "1.1.0"\n}\n',
      ];
      for (const bad of malformedLockfiles) {
        expect(() => parseLockfileProviders(bad)).toThrow();
      }

      // Per-listing containment in a batch: malformed lockfile fails ONLY its own listing
      const badMod = join(repoDir, "deploy/bad-lock");
      const goodMod = join(repoDir, "deploy/good-lock");
      await mkdir(badMod, { recursive: true });
      await mkdir(goodMod, { recursive: true });
      await writeFile(
        join(badMod, "main.tf"),
        `resource "edge_sqlite_database" "db" {\n  name = "db"\n}\n`,
      );
      await writeFile(
        join(badMod, ".terraform.lock.hcl"),
        malformedLockfiles[0]!,
      );
      await writeFile(
        join(goodMod, "main.tf"),
        `resource "edge_sqlite_database" "db" {\n  name = "db"\n}\n`,
      );
      await writeFile(join(goodMod, ".terraform.lock.hcl"), validLock);

      const summary = await checkCatalogConformance(
        [
          {
            id: "tako/bad-lock",
            git: "https://github.com/takos-inc/demo.git",
            path: "deploy/bad-lock",
          },
          {
            id: "tako/good-lock",
            git: "https://github.com/takos-inc/demo.git",
            path: "deploy/good-lock",
          },
        ],
        {
          expectedEdgeProviderVersion: "1.0.1",
          allowedForms: SUPPORTED_EDGE_1_0_1_FORMS,
          resolveGitRefs: async () => [
            { ref: "refs/tags/v1.0.0", commit: "3".repeat(40) },
          ],
          checkoutSource: async () => ({ repoDir, cleanup: () => {} }),
        },
      );
      expect(summary.ok).toBe(false);
      expect(summary.checkedCount).toBe(2);
      expect(summary.listings[0]?.ok).toBe(false);
      expect(summary.listings[0]?.violations.map((v) => v.code)).toContain(
        "invalid_terraform_lockfile",
      );
      expect(summary.listings[1]?.ok).toBe(true);
    }));

  test("hardens AST detectUnguardedAssetsFetch against strings, comments, destructuring, brackets, and control-flow bypasses", () => {
    // 1. Strings, template literals, and comments do NOT produce false positives or corrupt braces
    expect(
      detectUnguardedAssetsFetch(`
        // env.ASSETS.fetch(req);
        /* env.ASSETS.fetch(req); */
        const a = "env.ASSETS.fetch(req)";
        const b = \`env.ASSETS.fetch(req)\`;
        export default {
          fetch(req, env) {
            if (env.ASSETS) {
              const trick = "}";
              return env.ASSETS.fetch(req);
            }
            return new Response(null, { status: 404 });
          }
        };
      `),
    ).toEqual([]);

    // String cannot spoof an enclosing `if (env.ASSETS) {`
    expect(
      detectUnguardedAssetsFetch(`
        export default {
          fetch(req, env) {
            const spoof = "if (env.ASSETS) {";
            return env.ASSETS.fetch(req);
          }
        };
      `),
    ).toHaveLength(1);

    // 2. Destructured bare ASSETS.fetch(...) and bracket access env["ASSETS"].fetch(...)
    expect(
      detectUnguardedAssetsFetch(
        `export default { fetch(req, { ASSETS }) { return ASSETS.fetch(req); } };`,
      ),
    ).toHaveLength(1);
    expect(
      detectUnguardedAssetsFetch(
        `export default { fetch(req, { ASSETS }) { if (!ASSETS) return new Response(null, { status: 404 }); return ASSETS.fetch(req); } };`,
      ),
    ).toEqual([]);
    expect(
      detectUnguardedAssetsFetch(
        `export default { fetch(req, env) { return env["ASSETS"].fetch(req); } };`,
      ),
    ).toHaveLength(1);
    expect(
      detectUnguardedAssetsFetch(
        `export default { fetch(req, env) { return env['ASSETS'].fetch(req); } };`,
      ),
    ).toHaveLength(1);
    expect(
      detectUnguardedAssetsFetch(
        `export default { fetch(req, env) { return env.ASSETS["fetch"](req); } };`,
      ),
    ).toHaveLength(1);
    expect(
      detectUnguardedAssetsFetch(
        `export default { fetch(req, env) { if (env["ASSETS"]) return env["ASSETS"].fetch(req); return new Response(null, { status: 404 }); } };`,
      ),
    ).toEqual([]);
    // env?.ASSETS.fetch(req) only guards nullish env, NOT missing ASSETS!
    expect(
      detectUnguardedAssetsFetch(
        `export default { fetch(req, env) { return env?.ASSETS.fetch(req); } };`,
      ),
    ).toHaveLength(1);

    // 3. Negated checks MUST NOT guard calls inside their then-branch
    for (const badNegated of [
      `export default { fetch(req, env) { if (!env.ASSETS) { return env.ASSETS.fetch(req); } } };`,
      `export default { fetch(req, env) { if (env.ASSETS === undefined) { return env.ASSETS.fetch(req); } } };`,
      `export default { fetch(req, env) { if (env.ASSETS == null) { return env.ASSETS.fetch(req); } } };`,
      `export default { fetch(req, env) { if (typeof env.ASSETS === "undefined") { return env.ASSETS.fetch(req); } } };`,
      `export default { fetch(req, env) { if (env.ASSETS === void 0) { return env.ASSETS.fetch(req); } } };`,
      `export default { fetch(req, env) { if (env.ASSETS === null) return new Response(null, { status: 404 }); return env.ASSETS.fetch(req); } };`,
    ]) {
      expect(detectUnguardedAssetsFetch(badNegated)).toHaveLength(1);
    }

    // Valid negated else-branch & early-exit guards
    for (const validNegated of [
      `export default { fetch(req, env) { if (!env.ASSETS) { return new Response(null, { status: 404 }); } else { return env.ASSETS.fetch(req); } } };`,
      `export default { fetch(req, env) { if (env.ASSETS == null) return new Response(null, { status: 404 }); return env.ASSETS.fetch(req); } };`,
      `export default { fetch(req, env) { if (env.ASSETS === void 0) throw new Error("missing"); return env.ASSETS.fetch(req); } };`,
      `export default { fetch(req, env) { if (!env.ASSETS || isBlocked) return new Response(null, { status: 404 }); return env.ASSETS.fetch(req); } };`,
      `export default { fetch(req, env) { return !env.ASSETS ? new Response(null, { status: 404 }) : env.ASSETS.fetch(req); } };`,
    ]) {
      expect(detectUnguardedAssetsFetch(validNegated)).toEqual([]);
    }

    // 4. Unrelated prior ternary, inverted ternary, and nested-if early-exit bypasses MUST be caught
    for (const bypass of [
      `export default { fetch(req, env) { const x = env.ASSETS ? 1 : 0; return env.ASSETS.fetch(req); } };`,
      `export default { fetch(req, env) { return env.ASSETS ? new Response("ok") : env.ASSETS.fetch(req); } };`,
      `export default { fetch(req, env) { if (other) { if (!env.ASSETS) return new Response(null, { status: 404 }); } return env.ASSETS.fetch(req); } };`,
      `export default { fetch(req, env) { if (!env.ASSETS) { console.log("missing"); } return env.ASSETS.fetch(req); } };`,
      `export default { fetch(req, env) { if (!env.ASSETS && other) return new Response(null, { status: 404 }); return env.ASSETS.fetch(req); } };`,
      `export default { fetch(req, env) { if (other || env.ASSETS) { return env.ASSETS.fetch(req); } } };`,
    ]) {
      expect(detectUnguardedAssetsFetch(bypass)).toHaveLength(1);
    }
  });

  test("tightens detectMissingExtensionlessHtmlRoutes for trailing slashes, relative/case-insensitive links, comments/prefetch, and all not_found_handling modes", async () => {
    // Trailing slash, relative links, uppercase HREF, and comment/prefetch mentioning .html
    const htmlWithVariants = `
      <html>
        <head><link rel="prefetch" href="/editor.html"></head>
        <body>
          <!-- editor.html and <a href="/ghost">commented out</a> -->
          <a HREF="/editor/">Editor</a>
          <a href="./docs">Docs</a>
          <a href="about">About</a>
          <form ACTION="./submit?next=1"></form>
          <script>const s = '<a href="/ghost2">not a real link</a>';</script>
        </body>
      </html>
    `;
    const result = detectMissingExtensionlessHtmlRoutes(
      [
        "index.html",
        "editor.html",
        "docs.html",
        "about.html",
        "submit.html",
        "ghost.html",
        "ghost2.html",
      ],
      htmlWithVariants,
    );
    expect(result.brokenCleanRoutes).toEqual([
      "about",
      "docs",
      "editor",
      "submit",
    ]);

    // Trailing-slash link `/editor/` is satisfied if `editor/index.html` exists
    expect(
      detectMissingExtensionlessHtmlRoutes(
        ["index.html", "editor.html", "editor/index.html"],
        `<a href="/editor/">Editor</a>`,
      ).brokenCleanRoutes,
    ).toEqual([]);

    // verifyArtifactManifests enforces static HTML routes for "none", "404-page", and null too (not just SPA)
    const indexHtml = `<html><body><a href="/editor/">Editor</a></body></html>`;
    const editorHtml = `<html><body>editor</body></html>`;
    const assetsManifest = JSON.stringify({
      files: [
        {
          path: "index.html",
          url: "https://cdn.takosumi.com/static-none/index.html",
          sha256: sha256(indexHtml),
          mediaType: "text/html",
        },
        {
          path: "editor.html",
          url: "https://cdn.takosumi.com/static-none/editor.html",
          sha256: sha256(editorHtml),
          mediaType: "text/html",
        },
      ],
    });
    const mockFetch = (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.endsWith("assets-manifest.json")) {
        return new Response(assetsManifest, { status: 200 });
      }
      if (u.endsWith("index.html"))
        return new Response(indexHtml, { status: 200 });
      return new Response(editorHtml, { status: 200 });
    }) as unknown as typeof fetch;

    for (const mode of ["single_page_application", "none", "404-page", null]) {
      const res = await verifyArtifactManifests(
        [
          {
            kind: "assets",
            url: "https://cdn.takosumi.com/static-none/assets-manifest.json",
            sha256: sha256(assetsManifest),
          },
        ],
        mockFetch,
        4,
        {},
        {
          checkStaticHtmlRoutes: true,
          isStaticOnly: true,
          notFoundHandling: mode,
        },
      );
      expect(res.violations.map((v) => v.code)).toEqual([
        "missing_extensionless_html_route",
      ]);
    }
  });

  test("mapBounded aborts new dequeues, drains in-flight tasks, and checkListingConformance contains unexpected audit errors", async () => {
    const started: number[] = [];
    let inflightFinished = false;

    await expect(
      mapBounded([0, 1, 2, 3, 4], 2, async (item) => {
        started.push(item);
        if (item === 0) {
          await new Promise((r) => setTimeout(r, 10));
          throw new Error("first-boom");
        }
        if (item === 1) {
          await new Promise((r) => setTimeout(r, 40));
          inflightFinished = true;
          throw new Error("second-boom");
        }
        return item;
      }),
    ).rejects.toThrow("first-boom");

    expect(inflightFinished).toBe(true);
    expect(started).toEqual([0, 1]);

    // Unexpected exception from auditModule is contained per listing and cleanup still runs
    let cleanedUp = 0;
    const summary = await checkCatalogConformance(
      [
        {
          id: "tako/crashes",
          git: "https://github.com/takos-inc/demo.git",
          path: "deploy/a",
        },
        {
          id: "tako/healthy",
          git: "https://github.com/takos-inc/demo.git",
          path: "deploy/b",
        },
      ],
      {
        listingConcurrency: 2,
        resolveGitRefs: async () => [
          { ref: "refs/tags/v1.0.0", commit: "4".repeat(40) },
        ],
        checkoutSource: async () => ({
          repoDir: "/tmp/unused",
          cleanup: () => {
            cleanedUp += 1;
          },
        }),
        auditModule: (_repoDir, modPath) => {
          if (modPath === "deploy/a") {
            throw new Error("simulated filesystem fault");
          }
          return {
            tfFileCount: 1,
            hasLockfile: true,
            edgeProviderVersion: "1.0.1",
            hasTakosumiManifest: false,
            isStaticOnly: false,
            notFoundHandling: null,
            declaredResources: [],
            declaredForms: [],
            rotatableResources: [],
            artifactPins: [],
            violations: [],
          };
        },
      },
    );
    expect(cleanedUp).toBe(2);
    expect(summary.ok).toBe(false);
    expect(summary.listings[0]?.ok).toBe(false);
    expect(summary.listings[0]?.violations.map((v) => v.code)).toEqual([
      "module_audit_error",
    ]);
    expect(summary.listings[1]?.ok).toBe(true);
  });
});

describe("catalog conformance — Edge Forms 2.0.0 dual-version support", () => {
  const EDGE_V2_LOCKFILE = `
provider "registry.opentofu.org/takos-inc/edge" {
  version     = "2.0.0"
  constraints = "~> 2.0"
}
`;

  const EDGE_V1_LOCKFILE = `
provider "registry.opentofu.org/takos-inc/edge" {
  version     = "1.0.1"
  constraints = "~> 1.0"
}
`;

  test("registers all 11 Edge 2.0.0 Forms with 2.0.0 as default while preserving 1.0.1", () => {
    expect(DEFAULT_REQUIRED_EDGE_PROVIDER_VERSION).toBe("2.0.0");
    expect(Object.keys(SUPPORTED_EDGE_FORMS_BY_VERSION).sort()).toEqual([
      "1.0.1",
      "2.0.0",
    ]);
    expect(Object.keys(EDGE_V2_RESOURCE_TO_FORM).sort()).toEqual([
      "edge_actor_namespace",
      "edge_container",
      "edge_cron_trigger",
      "edge_custom_domain",
      "edge_kv_namespace",
      "edge_object_bucket",
      "edge_queue",
      "edge_queue_consumer",
      "edge_sqlite_database",
      "edge_sqlite_migration",
      "edge_worker",
    ]);
    expect([...SUPPORTED_EDGE_2_0_0_FORMS].sort()).toEqual([
      "ActorNamespace/2.0.0",
      "Container/2.0.0",
      "CronTrigger/2.0.0",
      "CustomDomain/2.0.0",
      "KVNamespace/2.0.0",
      "ObjectBucket/2.0.0",
      "Queue/2.0.0",
      "QueueConsumer/2.0.0",
      "SQLiteDatabase/2.0.0",
      "SQLiteMigration/2.0.0",
      "Worker/2.0.0",
    ]);
    expect(isEdgeV2Version("1.0.1")).toBe(false);
    expect(isEdgeV2Version("2.0.0")).toBe(true);
    expect(edgeResourceToFormMap("1.0.1")).toBe(EDGE_RESOURCE_TO_FORM);
    expect(edgeResourceToFormMap("2.0.0")).toBe(EDGE_V2_RESOURCE_TO_FORM);
    expect(maxManifestFilesForEdgeVersion("1.0.1")).toBe(MAX_MANIFEST_FILES);
    expect(maxManifestFilesForEdgeVersion("2.0.0")).toBe(
      MAX_EDGE_V2_MANIFEST_FILES,
    );
    expect(MAX_MANIFEST_FILES).toBe(512);
    expect(MAX_EDGE_V2_MANIFEST_FILES).toBe(2048);

    const singleLineObj = parseHclObjectAttributes(
      `{ compatibility_date = "2026-04-01", assets = { manifest = local.a, html_handling = "none" } }`,
    );
    expect(singleLineObj?.get("compatibility_date")).toBe('"2026-04-01"');
    expect(singleLineObj?.has("assets")).toBe(true);
  });

  test("audits all 11 Edge 2.0.0 resources in place without requiring create_before_destroy or content-addressed names", () =>
    withTempRepo(async (repoDir) => {
      const modDir = join(repoDir, "deploy/edge-v2");
      await mkdir(modDir, { recursive: true });
      await writeFile(join(modDir, ".terraform.lock.hcl"), EDGE_V2_LOCKFILE);
      await writeFile(
        join(modDir, "main.tf"),
        `
resource "edge_sqlite_database" "db" {
  name = "app-db"
  spec = {}
}

resource "edge_sqlite_migration" "schema" {
  name = "app-schema"
  spec = {
    database = { resource_uid = edge_sqlite_database.db.id }
    manifest = {
      url    = var.schema_manifest_url
      sha256 = var.schema_manifest_sha256
    }
  }
}

resource "edge_kv_namespace" "cache" {
  name = "app-cache"
}

resource "edge_object_bucket" "uploads" {
  name = "app-uploads"
  spec = {}
}

resource "edge_queue" "jobs" {
  name = "app-jobs"
  spec = {}
}

resource "edge_actor_namespace" "rooms" {
  name = "app-rooms"
  spec = {
    class_name = "RoomActor"
  }
}

resource "edge_container" "backend" {
  name = "app-backend"
  spec = {
    image = "registry.example.com/app/backend@sha256:${"c".repeat(64)}"
    port  = 8080
  }
}

resource "edge_worker" "app" {
  name = "app-worker"
  spec = {
    compatibility_date = "2026-04-01"
    code = {
      manifest = {
        url    = var.worker_manifest_url
        sha256 = var.worker_manifest_sha256
      }
    }
    assets = {
      manifest = {
        url    = var.assets_manifest_url
        sha256 = var.assets_manifest_sha256
      }
      binding            = "ASSETS"
      run_worker_first   = true
      html_handling      = "auto-trailing-slash"
      not_found_handling = "single-page-application"
    }
  }
}

resource "edge_custom_domain" "public" {
  name = "app-domain"
  spec = {
    hostname = "app.example.com"
    target   = { resource_uid = edge_worker.app.id }
  }
}

resource "edge_queue_consumer" "jobs" {
  name = "app-jobs-consumer"
  spec = {
    queue  = { resource_uid = edge_queue.jobs.id }
    worker = { resource_uid = edge_worker.app.id }
  }
}

resource "edge_cron_trigger" "nightly" {
  name = "app-nightly"
  spec = {
    worker   = { resource_uid = edge_worker.app.id }
    schedule = "0 3 * * *"
  }
}
`,
      );
      await writeFile(
        join(modDir, "variables.tf"),
        `
variable "worker_manifest_url" {
  type    = string
  default = "https://artifacts.takosumi.com/v2/worker-manifest.json"
}
variable "worker_manifest_sha256" {
  type    = string
  default = "${"a".repeat(64)}"
}
variable "assets_manifest_url" {
  type    = string
  default = "https://artifacts.takosumi.com/v2/assets-manifest.json"
}
variable "assets_manifest_sha256" {
  type    = string
  default = "${"b".repeat(64)}"
}
variable "schema_manifest_url" {
  type    = string
  default = "https://artifacts.takosumi.com/v2/schema-manifest.json"
}
variable "schema_manifest_sha256" {
  type    = string
  default = "${"c".repeat(64)}"
}
`,
      );

      const audit = auditModuleDirectory(repoDir, "deploy/edge-v2", {
        expectedEdgeProviderVersion: "2.0.0",
        allowedForms: SUPPORTED_EDGE_2_0_0_FORMS,
      });
      expect(audit.violations).toEqual([]);
      expect(audit.edgeProviderVersion).toBe("2.0.0");
      expect(audit.isStaticOnly).toBe(false);
      expect(audit.htmlHandling).toBe("auto-trailing-slash");
      expect(audit.notFoundHandling).toBe("single-page-application");
      expect(audit.hasDeclaredAssetsBinding).toBe(true);
      expect(audit.rotatableResources).toEqual([]);
      expect(audit.declaredForms).toEqual(
        [...SUPPORTED_EDGE_2_0_0_FORMS].sort(),
      );
      expect(audit.artifactPins.map((pin) => pin.kind)).toEqual([
        "worker",
        "assets",
        "schema",
      ]);
    }));

  test("rejects v1-only resources under 2.0.0 and v2-only resources under 1.0.1", () =>
    withTempRepo(async (repoDir) => {
      // 1. v1-only resources rejected under 2.0.0
      const v1Dir = join(repoDir, "deploy/v1-mod");
      await mkdir(v1Dir, { recursive: true });
      await writeFile(join(v1Dir, ".terraform.lock.hcl"), EDGE_V2_LOCKFILE);
      await writeFile(
        join(v1Dir, "main.tf"),
        `
resource "edge_module_worker" "app" {
  name = "app"
}
resource "edge_worker_bundle" "app" {
  name = "app-bundle"
}
resource "edge_sqlite_migration_set" "schema" {
  name = "app-schema"
}
resource "edge_at_least_once_queue" "jobs" {
  name = "app-jobs"
}
resource "edge_worker_cron_trigger" "nightly" {
  name = "app-nightly"
}
`,
      );
      const v1UnderV2 = auditModuleDirectory(repoDir, "deploy/v1-mod", {
        expectedEdgeProviderVersion: "2.0.0",
        allowedForms: SUPPORTED_EDGE_2_0_0_FORMS,
      });
      const unknownInV2 = v1UnderV2.violations
        .filter((v) => v.code === "unknown_edge_resource_type")
        .map((v) => v.message);
      expect(unknownInV2).toHaveLength(5);
      expect(v1UnderV2.rotatableResources).toEqual([]);

      // 2. v2-only resources rejected under 1.0.1 (and edge_container rejected as unsupported Container/1.0.0)
      const v2Dir = join(repoDir, "deploy/v2-mod");
      await mkdir(v2Dir, { recursive: true });
      await writeFile(join(v2Dir, ".terraform.lock.hcl"), EDGE_V1_LOCKFILE);
      await writeFile(
        join(v2Dir, "main.tf"),
        `
resource "edge_worker" "app" {
  name = "app"
  spec = {
    compatibility_date = "2026-04-01"
    code = { manifest = { url = "https://artifacts.takosumi.com/w.json", sha256 = "${"a".repeat(64)}" } }
  }
}
resource "edge_custom_domain" "dom" {
  name = "dom"
}
resource "edge_sqlite_migration" "mig" {
  name = "mig"
}
resource "edge_queue" "q" {
  name = "q"
}
resource "edge_cron_trigger" "cron" {
  name = "cron"
}
resource "edge_container" "box" {
  name = "box"
}
`,
      );
      const v2UnderV1 = auditModuleDirectory(repoDir, "deploy/v2-mod", {
        expectedEdgeProviderVersion: "1.0.1",
        allowedForms: SUPPORTED_EDGE_1_0_1_FORMS,
      });
      const unknownInV1 = v2UnderV1.violations.filter(
        (v) => v.code === "unknown_edge_resource_type",
      );
      expect(unknownInV1).toHaveLength(5);
      expect(
        v2UnderV1.violations.some(
          (v) =>
            v.code === "unsupported_edge_form" &&
            v.message.includes("Container/1.0.0"),
        ),
      ).toBe(true);
    }));

  test("validates edge_worker code/assets and edge_sqlite_migration manifest pin requirements under 2.0.0", () =>
    withTempRepo(async (repoDir) => {
      const modDir = join(repoDir, "deploy/missing-pins");
      await mkdir(modDir, { recursive: true });
      await writeFile(join(modDir, ".terraform.lock.hcl"), EDGE_V2_LOCKFILE);
      await writeFile(
        join(modDir, "main.tf"),
        `
resource "edge_worker" "app" {
  name = "app"
  spec = {
    compatibility_date = "2026-04-01"
    code = {
      manifest = {
        url    = var.worker_manifest_url
        sha256 = var.worker_manifest_sha256
      }
    }
    assets = {
      manifest = {
        url    = var.assets_manifest_url
        sha256 = var.assets_manifest_sha256
      }
    }
  }
}

resource "edge_sqlite_migration" "schema" {
  name = "app-schema"
  spec = {
    database = { resource_uid = "db_1" }
    manifest = {
      url    = var.schema_manifest_url
      sha256 = var.schema_manifest_sha256
    }
  }
}
`,
      );
      await writeFile(
        join(modDir, "variables.tf"),
        `
variable "worker_manifest_url" { type = string }
variable "worker_manifest_sha256" { type = string }
variable "assets_manifest_url" { type = string }
variable "assets_manifest_sha256" { type = string }
variable "schema_manifest_url" { type = string }
variable "schema_manifest_sha256" { type = string }
`,
      );

      const audit = auditModuleDirectory(repoDir, "deploy/missing-pins", {
        expectedEdgeProviderVersion: "2.0.0",
        allowedForms: SUPPORTED_EDGE_2_0_0_FORMS,
      });
      const codes = audit.violations.map((v) => v.code).sort();
      expect(codes).toEqual([
        "missing_assets_manifest_defaults",
        "missing_schema_manifest_defaults",
        "missing_worker_manifest_defaults",
      ]);
    }));

  test("checks literal asset routing on every Edge 2.0 Worker without guessing dynamic options", () =>
    withTempRepo(async (repoDir) => {
      const module = join(repoDir, "app");
      await mkdir(module);
      await writeFile(join(module, ".terraform.lock.hcl"), EDGE_V2_LOCKFILE);
      const audit = async (assets: string) => {
        await writeFile(
          join(module, "main.tf"),
          `
locals {
  routing = ${assets}
}
resource "edge_worker" "first" {
  spec = { assets = { not_found_handling = "404-page" } }
}
resource "edge_worker" "app" {
  spec = {
    code   = { manifest = var.worker }
    assets = local.routing
  }
}
`,
        );
        return auditModuleDirectory(repoDir, "app", {
          expectedEdgeProviderVersion: "2.0.0",
        }).violations.filter(
          (issue) => issue.code === "invalid_edge_worker_asset_routing",
        );
      };

      const errors = await audit(
        '{ html_handling = "auto_trailing_slash", not_found_handling = "single_page_application" }',
      );
      expect(errors).toHaveLength(2);
      expect(errors[0]?.message).toContain("edge_worker.app");
      expect(errors[0]?.message).toContain("auto-trailing-slash");
      expect(errors[1]?.message).toContain("single-page-application");

      for (const routing of [
        '{ html_handling = "auto-trailing-slash", not_found_handling = "single-page-application" }',
        '{ html_handling = "drop-trailing-slash", not_found_handling = "none" }',
        '{ html_handling = "force-trailing-slash", not_found_handling = "404-page" }',
        '{ html_handling = "none" }',
        "{ not_found_handling = var.fallback }",
        'merge({ not_found_handling = "old" }, var.options)',
        'var.use_assets ? { not_found_handling = "old" } : null',
      ]) {
        expect(await audit(routing)).toEqual([]);
      }
    }));

  test("enforces static edge_worker HTML routing by html_handling and ASSETS guard by assets.binding under 2.0.0", () =>
    withTempRepo(async (repoDir) => {
      const indexHtml = `<html><body><a href="/editor">Editor</a></body></html>`;
      const editorHtml = `<html><body>editor</body></html>`;
      const assetsManifest = JSON.stringify({
        files: [
          {
            path: "index.html",
            url: "https://cdn.takosumi.com/v2-static/index.html",
            sha256: sha256(indexHtml),
            mediaType: "text/html",
          },
          {
            path: "editor.html",
            url: "https://cdn.takosumi.com/v2-static/editor.html",
            sha256: sha256(editorHtml),
            mediaType: "text/html",
          },
        ],
      });
      const assetsManifestSha = sha256(assetsManifest);
      const workerJsUnguardedAssets = `export default { fetch(req, env) { return env.ASSETS.fetch(req); } };`;
      const workerManifest = JSON.stringify({
        entrypoint: "worker.js",
        files: [
          {
            path: "worker.js",
            url: "https://cdn.takosumi.com/v2-worker/worker.js",
            sha256: sha256(workerJsUnguardedAssets),
            moduleType: "esm",
          },
        ],
      });
      const workerManifestSha = sha256(workerManifest);

      const mockFetch = (async (input: RequestInfo | URL) => {
        const u = String(input);
        if (u.endsWith("assets-manifest.json")) {
          return new Response(assetsManifest, { status: 200 });
        }
        if (u.endsWith("index.html")) {
          return new Response(indexHtml, { status: 200 });
        }
        if (u.endsWith("editor.html")) {
          return new Response(editorHtml, { status: 200 });
        }
        if (u.endsWith("worker-manifest.json")) {
          return new Response(workerManifest, { status: 200 });
        }
        if (u.endsWith("worker.js")) {
          return new Response(workerJsUnguardedAssets, { status: 200 });
        }
        return new Response("not found", { status: 404 });
      }) as unknown as typeof fetch;

      // 1. Static-only edge_worker with default html_handling ("auto-trailing-slash") passes clean HTML routes
      const staticAutoDir = join(repoDir, "deploy/static-auto");
      await mkdir(staticAutoDir, { recursive: true });
      await writeFile(
        join(staticAutoDir, ".terraform.lock.hcl"),
        EDGE_V2_LOCKFILE,
      );
      await writeFile(
        join(staticAutoDir, "main.tf"),
        `
resource "edge_worker" "site" {
  name = "demo-site"
  spec = {
    compatibility_date = "2026-04-01"
    assets = {
      manifest           = { url = var.assets_manifest_url, sha256 = var.assets_manifest_sha256 }
      not_found_handling = "404-page"
    }
  }
}
`,
      );
      await writeFile(
        join(staticAutoDir, "variables.tf"),
        `
variable "assets_manifest_url" { default = "https://cdn.takosumi.com/v2-static/assets-manifest.json" }
variable "assets_manifest_sha256" { default = "${assetsManifestSha}" }
`,
      );

      const staticAutoReport = await checkListingConformance(
        {
          id: "tako/static-auto",
          git: "https://github.com/takos-inc/demo.git",
          path: "deploy/static-auto",
        },
        {
          expectedEdgeProviderVersion: "2.0.0",
          allowedForms: SUPPORTED_EDGE_2_0_0_FORMS,
          checkStaticHtmlRoutes: true,
          checkWorkerAssetsGuard: true,
          fetchImpl: mockFetch,
          resolveGitRefs: async () => [
            { ref: "refs/tags/v2.0.0", commit: "5".repeat(40) },
          ],
          checkoutSource: async () => ({ repoDir, cleanup: () => {} }),
        },
      );
      expect(staticAutoReport.ok).toBe(true);
      expect(staticAutoReport.isStaticOnly).toBe(true);
      expect(staticAutoReport.htmlHandling).toBe("auto-trailing-slash");
      expect(staticAutoReport.notFoundHandling).toBe("404-page");

      // 2. Static-only edge_worker with html_handling = "none" fails missing_extensionless_html_route
      const staticNoneDir = join(repoDir, "deploy/static-none");
      await mkdir(staticNoneDir, { recursive: true });
      await writeFile(
        join(staticNoneDir, ".terraform.lock.hcl"),
        EDGE_V2_LOCKFILE,
      );
      await writeFile(
        join(staticNoneDir, "main.tf"),
        `
resource "edge_worker" "site" {
  name = "demo-site"
  spec = {
    compatibility_date = "2026-04-01"
    assets = {
      manifest      = { url = var.assets_manifest_url, sha256 = var.assets_manifest_sha256 }
      html_handling = "none"
    }
  }
}
`,
      );
      await writeFile(
        join(staticNoneDir, "variables.tf"),
        `
variable "assets_manifest_url" { default = "https://cdn.takosumi.com/v2-static/assets-manifest.json" }
variable "assets_manifest_sha256" { default = "${assetsManifestSha}" }
`,
      );

      const staticNoneReport = await checkListingConformance(
        {
          id: "tako/static-none",
          git: "https://github.com/takos-inc/demo.git",
          path: "deploy/static-none",
        },
        {
          expectedEdgeProviderVersion: "2.0.0",
          allowedForms: SUPPORTED_EDGE_2_0_0_FORMS,
          checkStaticHtmlRoutes: true,
          checkWorkerAssetsGuard: true,
          fetchImpl: mockFetch,
          resolveGitRefs: async () => [
            { ref: "refs/tags/v2.0.0", commit: "5".repeat(40) },
          ],
          checkoutSource: async () => ({ repoDir, cleanup: () => {} }),
        },
      );
      expect(staticNoneReport.ok).toBe(false);
      expect(staticNoneReport.isStaticOnly).toBe(true);
      expect(staticNoneReport.htmlHandling).toBe("none");
      expect(staticNoneReport.violations.map((v) => v.code)).toEqual([
        "missing_extensionless_html_route",
      ]);

      // 3. Dynamic edge_worker WITHOUT assets.binding = "ASSETS" rejects unguarded env.ASSETS.fetch()
      const noBindingDir = join(repoDir, "deploy/worker-no-assets-binding");
      await mkdir(noBindingDir, { recursive: true });
      await writeFile(
        join(noBindingDir, ".terraform.lock.hcl"),
        EDGE_V2_LOCKFILE,
      );
      await writeFile(
        join(noBindingDir, "main.tf"),
        `
resource "edge_worker" "app" {
  name = "demo-app"
  spec = {
    compatibility_date = "2026-04-01"
    code = {
      manifest = { url = var.worker_manifest_url, sha256 = var.worker_manifest_sha256 }
    }
    assets = {
      manifest = { url = var.assets_manifest_url, sha256 = var.assets_manifest_sha256 }
    }
  }
}
`,
      );
      await writeFile(
        join(noBindingDir, "variables.tf"),
        `
variable "worker_manifest_url" { default = "https://cdn.takosumi.com/v2-worker/worker-manifest.json" }
variable "worker_manifest_sha256" { default = "${workerManifestSha}" }
variable "assets_manifest_url" { default = "https://cdn.takosumi.com/v2-static/assets-manifest.json" }
variable "assets_manifest_sha256" { default = "${assetsManifestSha}" }
`,
      );
      const noBindingReport = await checkListingConformance(
        {
          id: "tako/no-binding",
          git: "https://github.com/takos-inc/demo.git",
          path: "deploy/worker-no-assets-binding",
        },
        {
          expectedEdgeProviderVersion: "2.0.0",
          allowedForms: SUPPORTED_EDGE_2_0_0_FORMS,
          checkStaticHtmlRoutes: true,
          checkWorkerAssetsGuard: true,
          fetchImpl: mockFetch,
          resolveGitRefs: async () => [
            { ref: "refs/tags/v2.0.0", commit: "5".repeat(40) },
          ],
          checkoutSource: async () => ({ repoDir, cleanup: () => {} }),
        },
      );
      expect(noBindingReport.ok).toBe(false);
      expect(noBindingReport.violations.map((v) => v.code)).toEqual([
        "unguarded_assets_binding_call",
      ]);

      // 4. Dynamic edge_worker WITH assets.binding = "ASSETS" allows env.ASSETS.fetch() per Worker/2.0.0 [WRK-4]
      const withBindingDir = join(repoDir, "deploy/worker-with-assets-binding");
      await mkdir(withBindingDir, { recursive: true });
      await writeFile(
        join(withBindingDir, ".terraform.lock.hcl"),
        EDGE_V2_LOCKFILE,
      );
      await writeFile(
        join(withBindingDir, "main.tf"),
        `
resource "edge_worker" "app" {
  name = "demo-app"
  spec = {
    compatibility_date = "2026-04-01"
    code = {
      manifest = { url = var.worker_manifest_url, sha256 = var.worker_manifest_sha256 }
    }
    assets = {
      manifest         = { url = var.assets_manifest_url, sha256 = var.assets_manifest_sha256 }
      binding          = "ASSETS"
      run_worker_first = true
    }
  }
}
`,
      );
      await writeFile(
        join(withBindingDir, "variables.tf"),
        `
variable "worker_manifest_url" { default = "https://cdn.takosumi.com/v2-worker/worker-manifest.json" }
variable "worker_manifest_sha256" { default = "${workerManifestSha}" }
variable "assets_manifest_url" { default = "https://cdn.takosumi.com/v2-static/assets-manifest.json" }
variable "assets_manifest_sha256" { default = "${assetsManifestSha}" }
`,
      );
      const withBindingReport = await checkListingConformance(
        {
          id: "tako/with-binding",
          git: "https://github.com/takos-inc/demo.git",
          path: "deploy/worker-with-assets-binding",
        },
        {
          expectedEdgeProviderVersion: "2.0.0",
          allowedForms: SUPPORTED_EDGE_2_0_0_FORMS,
          checkStaticHtmlRoutes: true,
          checkWorkerAssetsGuard: true,
          fetchImpl: mockFetch,
          resolveGitRefs: async () => [
            { ref: "refs/tags/v2.0.0", commit: "5".repeat(40) },
          ],
          checkoutSource: async () => ({ repoDir, cleanup: () => {} }),
        },
      );
      expect(withBindingReport.ok).toBe(true);
      expect(withBindingReport.violations).toEqual([]);
    }));

  test("enforces 2048 file cap for Edge 2.0.0 while keeping 512 for Edge 1.0.1 and validates v2 moduleType/mediaType", async () => {
    const fileBody = "ok";
    const fileSha = sha256(fileBody);
    const makeAssetsManifest = (count: number): string =>
      JSON.stringify({
        files: Array.from({ length: count }, (_, idx) => ({
          path: `a/${idx}.txt`,
          url: `https://cdn.takosumi.com/cap/${idx}.txt`,
          sha256: fileSha,
          mediaType: "text/plain",
        })),
      });

    const m513 = makeAssetsManifest(513);
    const m2048 = makeAssetsManifest(2048);
    const m2049 = makeAssetsManifest(2049);
    const wasmBytes = "wasm";
    const esmBytes =
      "export default { fetch() { return new Response('ok'); } };";
    const sqlBytes = "CREATE TABLE t (id INTEGER PRIMARY KEY);";
    const v2WorkerWithWasm = JSON.stringify({
      entrypoint: "worker.js",
      files: [
        {
          path: "worker.js",
          url: "https://cdn.takosumi.com/v2-mod/worker.js",
          sha256: sha256(esmBytes),
          moduleType: "esm",
        },
        {
          path: "helper.wasm",
          url: "https://cdn.takosumi.com/v2-mod/helper.wasm",
          sha256: sha256(wasmBytes),
          moduleType: "wasm",
        },
      ],
    });
    const v2WorkerBadModuleType = JSON.stringify({
      entrypoint: "worker.js",
      files: [
        {
          path: "worker.js",
          url: "https://cdn.takosumi.com/v2-mod/worker.js",
          sha256: sha256(esmBytes),
          moduleType: "cjs",
        },
      ],
    });
    const v2SchemaNoMediaType = JSON.stringify({
      files: [
        {
          path: "0001_init.sql",
          url: "https://cdn.takosumi.com/v2-mod/0001_init.sql",
          sha256: sha256(sqlBytes),
        },
      ],
    });

    const mockFetch = (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.endsWith("m513.json")) return new Response(m513, { status: 200 });
      if (u.endsWith("m2048.json")) return new Response(m2048, { status: 200 });
      if (u.endsWith("m2049.json")) return new Response(m2049, { status: 200 });
      if (u.endsWith("v2-worker-ok.json"))
        return new Response(v2WorkerWithWasm, { status: 200 });
      if (u.endsWith("v2-worker-bad.json"))
        return new Response(v2WorkerBadModuleType, { status: 200 });
      if (u.endsWith("v2-schema.json"))
        return new Response(v2SchemaNoMediaType, { status: 200 });
      if (u.endsWith("worker.js"))
        return new Response(esmBytes, { status: 200 });
      if (u.endsWith("helper.wasm"))
        return new Response(wasmBytes, { status: 200 });
      if (u.endsWith("0001_init.sql"))
        return new Response(sqlBytes, { status: 200 });
      return new Response(fileBody, { status: 200 });
    }) as unknown as typeof fetch;

    // 513 files rejected under 1.0.1, accepted under 2.0.0
    const v1OverCap = await verifyArtifactManifests(
      [
        {
          kind: "assets",
          url: "https://cdn.takosumi.com/cap/m513.json",
          sha256: sha256(m513),
        },
      ],
      mockFetch,
      32,
      {},
      { edgeVersion: "1.0.1" },
    );
    expect(v1OverCap.violations.map((v) => v.code)).toEqual([
      "artifact_manifest_too_many_files",
    ]);

    const v2UnderCap = await verifyArtifactManifests(
      [
        {
          kind: "assets",
          url: "https://cdn.takosumi.com/cap/m513.json",
          sha256: sha256(m513),
        },
      ],
      mockFetch,
      32,
      {},
      { edgeVersion: "2.0.0" },
    );
    expect(v2UnderCap.violations).toEqual([]);
    expect(v2UnderCap.manifests[0]?.files).toHaveLength(513);

    // 2048 passes under 2.0.0; 2049 fails under 2.0.0
    const v2AtCap = await verifyArtifactManifests(
      [
        {
          kind: "assets",
          url: "https://cdn.takosumi.com/cap/m2048.json",
          sha256: sha256(m2048),
        },
      ],
      mockFetch,
      64,
      {},
      { edgeVersion: "2.0.0" },
    );
    expect(v2AtCap.violations).toEqual([]);
    expect(v2AtCap.manifests[0]?.files).toHaveLength(2048);

    const v2OverCap = await verifyArtifactManifests(
      [
        {
          kind: "assets",
          url: "https://cdn.takosumi.com/cap/m2049.json",
          sha256: sha256(m2049),
        },
      ],
      mockFetch,
      32,
      {},
      { edgeVersion: "2.0.0" },
    );
    expect(v2OverCap.violations.map((v) => v.code)).toEqual([
      "artifact_manifest_too_many_files",
    ]);

    // Worker/2.0.0 code manifest (no mediaType, moduleType esm/wasm) and SQLiteMigration/2.0.0 schema manifest (no mediaType) pass
    const v2ManifestsOk = await verifyArtifactManifests(
      [
        {
          kind: "worker",
          url: "https://cdn.takosumi.com/v2-mod/v2-worker-ok.json",
          sha256: sha256(v2WorkerWithWasm),
        },
        {
          kind: "schema",
          url: "https://cdn.takosumi.com/v2-mod/v2-schema.json",
          sha256: sha256(v2SchemaNoMediaType),
        },
      ],
      mockFetch,
      8,
      {},
      { edgeVersion: "2.0.0" },
    );
    expect(v2ManifestsOk.violations).toEqual([]);

    // Invalid moduleType rejected fail-closed
    const v2BadModType = await verifyArtifactManifests(
      [
        {
          kind: "worker",
          url: "https://cdn.takosumi.com/v2-mod/v2-worker-bad.json",
          sha256: sha256(v2WorkerBadModuleType),
        },
      ],
      mockFetch,
      8,
      {},
      { edgeVersion: "2.0.0" },
    );
    expect(v2BadModType.violations.map((v) => v.code)).toContain(
      "artifact_file_invalid_module_type",
    );
  });

  test("Edge 2.0.0: resolveHclObjectExpr resolves spec = merge(...), locals, parens, and ternaries", async () => {
    const locals = new Map<string, string>([
      [
        "base_spec",
        `{
          compatibility_date = "2026-04-01"
          assets = local.assets_cfg
        }`,
      ],
      [
        "assets_cfg",
        `merge(
          {
            manifest           = { url = var.assets_manifest_url, sha256 = var.assets_manifest_sha256 }
            html_handling      = "none"
            not_found_handling = "single-page-application"
          },
          { binding = "ASSETS", run_worker_first = true }
        )`,
      ],
    ]);

    const merged = resolveHclObjectExpr(
      `(merge(local.base_spec, var.enable_code ? { code = { manifest = { url = var.worker_manifest_url, sha256 = var.worker_manifest_sha256 } } } : {}))`,
      locals,
    );
    expect(merged).not.toBeNull();
    expect(merged?.get("compatibility_date")).toBe('"2026-04-01"');
    expect(merged?.has("code")).toBe(true);
    expect(merged?.has("assets")).toBe(true);

    const resolvedAssets = resolveHclObjectExpr(merged?.get("assets"), locals);
    expect(resolvedAssets?.get("binding")).toBe('"ASSETS"');
    expect(resolvedAssets?.get("html_handling")).toBe('"none"');
    expect(resolvedAssets?.get("not_found_handling")).toBe(
      '"single-page-application"',
    );

    const dir = await mkdtemp(join(tmpdir(), "merge-spec-"));
    try {
      const modDir = join(dir, "deploy", "takoform-edge-v2");
      await mkdir(modDir, { recursive: true });
      await writeFile(
        join(modDir, ".terraform.lock.hcl"),
        `provider "registry.opentofu.org/takos-inc/edge" {\n  version = "2.0.0"\n}\n`,
      );
      await writeFile(
        join(modDir, "variables.tf"),
        `
variable "worker_manifest_url" {
  default = "https://cdn.takosumi.com/merge/worker-manifest.json"
}
variable "worker_manifest_sha256" {
  default = "1111111111111111111111111111111111111111111111111111111111111111"
}
variable "assets_manifest_url" {
  default = "https://cdn.takosumi.com/merge/assets-manifest.json"
}
variable "assets_manifest_sha256" {
  default = "2222222222222222222222222222222222222222222222222222222222222222"
}
`,
      );
      await writeFile(
        join(modDir, "main.tf"),
        `
terraform {
  required_providers {
    edge = {
      source  = "registry.opentofu.org/takos-inc/edge"
      version = "~> 2.0"
    }
  }
}

locals {
  base_spec = {
    compatibility_date = "2026-04-01"
    assets = {
      manifest           = { url = var.assets_manifest_url, sha256 = var.assets_manifest_sha256 }
      binding            = "ASSETS"
      run_worker_first   = true
      html_handling      = "auto-trailing-slash"
      not_found_handling = "single-page-application"
    }
  }
}

resource "edge_worker" "app" {
  name = "merged-app"
  spec = merge(local.base_spec, {
    code = {
      manifest = { url = var.worker_manifest_url, sha256 = var.worker_manifest_sha256 }
    }
  })
}
`,
      );

      const audit = await auditModuleDirectory(dir, "deploy/takoform-edge-v2", {
        expectedEdgeProviderVersion: "2.0.0",
        allowedForms: SUPPORTED_EDGE_FORMS_BY_VERSION["2.0.0"],
      });
      expect(audit.violations).toEqual([]);
      expect(audit.isStaticOnly).toBe(false);
      expect(audit.hasDeclaredAssetsBinding).toBe(true);
      expect(audit.htmlHandling).toBe("auto-trailing-slash");
      expect(audit.notFoundHandling).toBe("single-page-application");
      expect(audit.artifactPins.map((p) => p.kind).sort()).toEqual([
        "assets",
        "worker",
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("catalog conformance — immutable Git ref enforcement", () => {
  test("requires an official pinned SHA to match its reviewed release tag", async () => {
    let checkoutCalled = false;
    const baseTarget = {
      id: "tako/release-pinned",
      git: "https://github.com/takos-inc/release-pinned.git",
      path: "deploy/takoform-edge-v2",
      ref: "a".repeat(40),
      releaseTag: "v2.5.5",
    };
    const refs = [
      { ref: "refs/tags/v2.5.5", commit: "b".repeat(40) },
      { ref: "refs/tags/v2.5.5^{}", commit: "c".repeat(40) },
    ];
    const mismatch = await checkListingConformance(baseTarget, {
      requireImmutableRef: true,
      resolveGitRefs: async () => refs,
      checkoutSource: async () => {
        checkoutCalled = true;
        throw new Error("must not checkout a mismatched release");
      },
    });
    expect(mismatch.ok).toBe(false);
    expect(mismatch.violations.map((v) => v.code)).toContain(
      "release_tag_commit_mismatch",
    );
    expect(mismatch.resolvedRef).toBe("v2.5.5");
    expect(mismatch.resolvedCommit).toBe("c".repeat(40));
    expect(checkoutCalled).toBe(false);

    const missingTag = await checkListingConformance(
      { ...baseTarget, releaseTag: "v2.5.6" },
      {
        requireImmutableRef: true,
        resolveGitRefs: async () => refs,
      },
    );
    expect(missingTag.violations.map((v) => v.code)).toContain(
      "release_tag_unreachable",
    );

    const olderDeclaredTag = await checkListingConformance(
      { ...baseTarget, ref: "b".repeat(40) },
      {
        requireImmutableRef: true,
        resolveGitRefs: async () => [
          { ref: "refs/tags/v2.5.5", commit: "b".repeat(40) },
          { ref: "refs/tags/v2.5.6", commit: "c".repeat(40) },
        ],
      },
    );
    expect(olderDeclaredTag.violations.map((v) => v.code)).toContain(
      "release_tag_not_latest",
    );
  });

  test("isImmutableGitRef accepts 40-char commit SHAs and SemVer tags and rejects mutable refs", () => {
    for (const valid of [
      "ae3838760248a6543e517cc5aa49fd5adc76fffc",
      "0".repeat(40),
      "v0.2.0",
      "v2.5.5",
      "v1.0.0-rc.1",
      "refs/tags/v2.0.0",
    ]) {
      expect(isImmutableGitRef(valid)).toBe(true);
    }

    for (const invalid of [
      undefined,
      null,
      "",
      "   ",
      "HEAD",
      "head",
      "main",
      "master",
      "develop",
      "refs/heads/main",
      "refs/heads/v2.0.0",
      "feature/foo",
      "latest",
      "v2.0",
      "AE3838760248A6543E517CC5AA49FD5ADC76FFFC",
      "ae3838760248",
      " ae3838760248a6543e517cc5aa49fd5adc76fffc ",
      "--upload-pack=sh",
    ]) {
      expect(isImmutableGitRef(invalid)).toBe(false);
    }
  });

  test("requireImmutableRef fails closed before calling git hooks on missing or mutable refs", async () => {
    let resolveCalled = false;
    for (const badRef of [undefined, "", "HEAD", "main", "refs/heads/main"]) {
      const report = await checkListingConformance(
        {
          id: "tako/test-app",
          git: "https://github.com/takos-inc/test-app.git",
          path: "deploy/takoform-edge-v2",
          ...(badRef !== undefined ? { ref: badRef } : {}),
        },
        {
          requireImmutableRef: true,
          resolveGitRefs: async () => {
            resolveCalled = true;
            return [];
          },
        },
      );
      expect(report.ok).toBe(false);
      expect(report.violations.map((v) => v.code)).toContain(
        "mutable_or_missing_git_ref",
      );
    }
    expect(resolveCalled).toBe(false);

    const summary = await checkCatalogConformance(
      [
        {
          id: "tako/unpinned",
          git: "https://github.com/takos-inc/unpinned.git",
          path: "deploy/takoform-edge-v2",
          availability: "visible",
        },
      ],
      {
        requireImmutableRef: true,
        resolveGitRefs: async () => {
          resolveCalled = true;
          return [];
        },
      },
    );
    expect(summary.ok).toBe(false);
    expect(summary.listings[0]?.violations.map((v) => v.code)).toContain(
      "mutable_or_missing_git_ref",
    );
    expect(resolveCalled).toBe(false);
  });

  test("requireImmutableRef accepts an exact 40-char commit SHA or verified SemVer tag", () =>
    withTempRepo(async (repoDir) => {
      const modDir = join(repoDir, "deploy/takoform-edge-v2");
      await mkdir(modDir, { recursive: true });
      await writeFile(
        join(modDir, ".terraform.lock.hcl"),
        `provider "registry.opentofu.org/takos-inc/edge" {\n  version = "2.0.0"\n}\n`,
      );
      await writeFile(
        join(modDir, "main.tf"),
        `
terraform {
  required_providers {
    edge = {
      source  = "registry.opentofu.org/takos-inc/edge"
      version = "~> 2.0"
    }
  }
}
resource "edge_kv_namespace" "store" {
  name = "demo-kv"
}
`,
      );
      const pinnedSha = "a".repeat(40);
      const bySha = await checkListingConformance(
        {
          id: "tako/pinned-sha",
          git: "https://github.com/takos-inc/pinned-sha.git",
          path: "deploy/takoform-edge-v2",
          ref: pinnedSha,
        },
        {
          requireImmutableRef: true,
          expectedEdgeProviderVersion: "2.0.0",
          allowedForms: SUPPORTED_EDGE_FORMS_BY_VERSION["2.0.0"],
          resolveGitRefs: async () => [
            { ref: "refs/heads/main", commit: "b".repeat(40) },
          ],
          checkoutSource: async (_git, ref, commit) => {
            expect(ref).toBe(pinnedSha);
            expect(commit).toBe(pinnedSha);
            return { repoDir, cleanup: () => {} };
          },
        },
      );
      expect(bySha.ok).toBe(true);
      expect(bySha.resolvedRef).toBe(pinnedSha);
      expect(bySha.resolvedCommit).toBe(pinnedSha);

      const byTag = await checkListingConformance(
        {
          id: "tako/pinned-tag",
          git: "https://github.com/takos-inc/pinned-tag.git",
          path: "deploy/takoform-edge-v2",
          ref: "v2.5.5",
        },
        {
          requireImmutableRef: true,
          expectedEdgeProviderVersion: "2.0.0",
          allowedForms: SUPPORTED_EDGE_FORMS_BY_VERSION["2.0.0"],
          resolveGitRefs: async () => [
            { ref: "refs/tags/v2.5.5", commit: "c".repeat(40) },
            { ref: "refs/tags/v2.5.5^{}", commit: pinnedSha },
          ],
          checkoutSource: async (_git, ref, commit) => {
            expect(ref).toBe("v2.5.5");
            expect(commit).toBe(pinnedSha);
            return { repoDir, cleanup: () => {} };
          },
        },
      );
      expect(byTag.ok).toBe(true);
      expect(byTag.resolvedRef).toBe("v2.5.5");
      expect(byTag.resolvedCommit).toBe(pinnedSha);
    }));
});
