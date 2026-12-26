#!/usr/bin/env bun

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const EDGE_STARTER_ENTRYPOINT = "index.mjs";
export const EDGE_STARTER_VERSION = "v2.0.0";
export const EDGE_STARTER_WORKER_SOURCE_COMMIT =
  "fbebb8b5a90cd90777612785e93b0f46210ede3d";
export const EDGE_STARTER_MANIFEST_SOURCE_COMMIT =
  "837207928f1f4a4cc359a0edb65bdd6c417b43b6";
export const EDGE_STARTER_SOURCE_PATH = join(
  repoRoot,
  "examples",
  "edge-starter",
  "src",
  EDGE_STARTER_ENTRYPOINT,
);
export const EDGE_STARTER_PUBLIC_DIR = join(
  repoRoot,
  "web",
  "public",
  "artifacts",
  "edge-starter",
  EDGE_STARTER_VERSION,
);
export const EDGE_STARTER_DEFAULT_BASE_URL = `https://raw.githubusercontent.com/takos-inc/takosumi-store/${EDGE_STARTER_MANIFEST_SOURCE_COMMIT}/web/public/artifacts/edge-starter/${EDGE_STARTER_VERSION}/`;
export const EDGE_STARTER_DEFAULT_WORKER_BASE_URL = `https://raw.githubusercontent.com/takos-inc/takosumi-store/${EDGE_STARTER_WORKER_SOURCE_COMMIT}/web/public/artifacts/edge-starter/${EDGE_STARTER_VERSION}/`;
export const EDGE_STARTER_FORM_URL =
  "https://edge.forms.takoform.com/forms/Worker/2.0.0/";

const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_URL_BYTES = 8192;
const RESERVED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".lan",
  ".home.arpa",
  ".test",
  ".invalid",
  ".example",
] as const;

const utf8Fatal = new TextDecoder("utf-8", { fatal: true });

function sha256(bytes: string | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function assertPublicHttpsUrl(value: string): URL {
  if (Buffer.byteLength(value, "utf8") > MAX_URL_BYTES) {
    throw new Error(`artifact URL exceeds ${MAX_URL_BYTES} bytes: ${value}`);
  }
  const parsed = new URL(value);
  if (
    parsed.href !== value ||
    parsed.protocol !== "https:" ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    value.includes("?") ||
    value.includes("#")
  ) {
    throw new Error(
      `artifact URL must be a canonical public https URL without port, credentials, query, or fragment: ${value}`,
    );
  }
  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    host === "localhost" ||
    !host.includes(".") ||
    host.startsWith("[") ||
    isIP(host) !== 0 ||
    RESERVED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))
  ) {
    throw new Error(`artifact URL hostname is not public DNS: ${value}`);
  }
  return parsed;
}

export async function buildEdgeStarterManifest(
  baseUrl = EDGE_STARTER_DEFAULT_BASE_URL,
  sourcePath = EDGE_STARTER_SOURCE_PATH,
  workerBaseUrl = EDGE_STARTER_DEFAULT_WORKER_BASE_URL,
) {
  const root = assertPublicHttpsUrl(
    baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`,
  );
  const workerRoot = assertPublicHttpsUrl(
    workerBaseUrl.endsWith("/") ? workerBaseUrl : `${workerBaseUrl}/`,
  );
  const workerBytes = await readFile(sourcePath);
  if (workerBytes.byteLength === 0 || workerBytes.byteLength > MAX_FILE_BYTES) {
    throw new Error("starter worker bundle must be 1 byte..16 MiB");
  }
  if (
    workerBytes.length >= 3 &&
    workerBytes[0] === 0xef &&
    workerBytes[1] === 0xbb &&
    workerBytes[2] === 0xbf
  ) {
    throw new Error("starter worker bundle must not start with UTF-8 BOM");
  }
  const sourceText = utf8Fatal.decode(workerBytes);
  if (
    /(?:^|[;\n])\s*import(?:\s+[^'"]*?\s+from)?\s*["'](?:node:|cloudflare:)[^"']+["']/mu.test(
      sourceText,
    )
  ) {
    throw new Error(
      "starter worker bundle must not import node:* or cloudflare:* modules",
    );
  }

  const workerUrl = new URL(EDGE_STARTER_ENTRYPOINT, workerRoot).href;
  assertPublicHttpsUrl(workerUrl);
  const workerSha256 = sha256(workerBytes);

  const manifestObj = {
    entrypoint: EDGE_STARTER_ENTRYPOINT,
    files: [
      {
        path: EDGE_STARTER_ENTRYPOINT,
        url: workerUrl,
        sha256: workerSha256,
        moduleType: "esm",
      },
    ],
  };
  const manifestJson = JSON.stringify(manifestObj, null, 2) + "\n";
  if (Buffer.byteLength(manifestJson, "utf8") > MAX_MANIFEST_BYTES) {
    throw new Error("Worker/2.0.0 manifest exceeds 1 MiB");
  }

  const manifestUrl = new URL("worker-manifest.json", root).href;
  assertPublicHttpsUrl(manifestUrl);
  const manifestSha256 = sha256(manifestJson);

  return {
    form: EDGE_STARTER_FORM_URL,
    workerBytes,
    workerUrl,
    workerSha256,
    manifestJson,
    manifestUrl,
    manifestSha256,
  };
}

export async function syncEdgeStarterArtifacts(
  options: {
    readonly check?: boolean;
    readonly baseUrl?: string;
    readonly workerBaseUrl?: string;
  } = {},
) {
  const built = await buildEdgeStarterManifest(
    options.baseUrl,
    undefined,
    options.workerBaseUrl,
  );
  const outWorker = join(EDGE_STARTER_PUBLIC_DIR, EDGE_STARTER_ENTRYPOINT);
  const outManifest = join(EDGE_STARTER_PUBLIC_DIR, "worker-manifest.json");
  if (options.check) {
    const existingWorker = await readFile(outWorker);
    const existingManifest = await readFile(outManifest, "utf8");
    if (!existingWorker.equals(built.workerBytes)) {
      throw new Error(
        `stale ${outWorker}; run bun scripts/prepare-edge-starter-artifacts.ts`,
      );
    }
    if (existingManifest !== built.manifestJson) {
      throw new Error(
        `stale ${outManifest}; run bun scripts/prepare-edge-starter-artifacts.ts`,
      );
    }
    return built;
  }
  await mkdir(EDGE_STARTER_PUBLIC_DIR, { recursive: true });
  await writeFile(outWorker, built.workerBytes);
  await writeFile(outManifest, built.manifestJson, "utf8");
  return built;
}

if (import.meta.main) {
  const check = process.argv.includes("--check");
  const built = await syncEdgeStarterArtifacts({ check });
  process.stdout.write(
    JSON.stringify(
      {
        form: built.form,
        worker_manifest_url: built.manifestUrl,
        worker_manifest_sha256: built.manifestSha256,
        worker_entrypoint_url: built.workerUrl,
        worker_entrypoint_sha256: built.workerSha256,
      },
      null,
      2,
    ) + "\n",
  );
}
