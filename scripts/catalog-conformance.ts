/**
 * Pre-publish conformance and reachability verification for visible
 * `takosumi-store` catalog listings.
 *
 * Enforces five checks before a catalog listing is promoted or kept visible:
 * 1. Git repository & target ref/tag reachability (explicit ref or highest
 *    SemVer tag, falling back to HEAD) over public HTTPS with hardened Git
 *    invocations.
 * 2. Presence of `.tf` root module files and `.terraform.lock.hcl` at the
 *    listing's `modulePath` (strictly contained inside the checked-out repo
 *    with no path traversal or symlinks).
 * 3. `.well-known/takosumi.json` (when present) `outputName` and `originOutput`
 *    references match declared non-sensitive, non-ephemeral `output` blocks.
 * 4. Rotatable Edge 1.0.0 resources (`edge_worker_bundle`,
 *    `edge_static_asset_bundle`, `edge_worker_version`,
 *    `edge_sqlite_migration_set`, `edge_sqlite_migration_application`) declare
 *    direct child `lifecycle { create_before_destroy = true }` blocks and
 *    content-addressed names, and no module file calls volatile drift-inducing
 *    functions (`timestamp()`, `uuid()`, `plantimestamp()`).
 * 5. Declared `worker_manifest_url` / `assets_manifest_url` /
 *    `schema_manifest_url` defaults and every file referenced inside those
 *    manifests are reachable over direct HTTP 200 (`redirect: "manual"`,
 *    `accept-encoding: identity`, zero redirects) with exact SHA-256 digest
 *    agreement and Takoserver v2.0.0 size/count bounds.
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import type { ListingsPageV2 } from "../spec/v2/api.ts";

export const ROTATABLE_EDGE_RESOURCE_TYPES = new Set([
  "edge_worker_bundle",
  "edge_static_asset_bundle",
  "edge_worker_version",
  "edge_sqlite_migration_set",
  "edge_sqlite_migration_application",
]);

export const FETCH_TIMEOUT_MS = 15_000;
export const DEFAULT_LISTING_CONCURRENCY = 4;
export const DEFAULT_ARTIFACT_CONCURRENCY = 10;
export const DEFAULT_ARTIFACT_MAX_RETRIES = 2;
export const DEFAULT_ARTIFACT_RETRY_DELAY_MS = 250;
export const DEFAULT_REQUIRED_EDGE_PROVIDER_VERSION = "1.0.1";
export const MAX_MANIFEST_BYTES = 1024 * 1024;
export const MAX_ARTIFACT_FILE_BYTES = 16 * 1024 * 1024;
export const MAX_AGGREGATE_MANIFEST_BYTES = 128 * 1024 * 1024;
export const MAX_MANIFEST_FILES = 512;
export const MAX_STORE_PAGE_BYTES = 4 * 1024 * 1024;
const MAX_CHILD_MODULE_DEPTH = 4;

export const EDGE_RESOURCE_TO_FORM: Readonly<Record<string, string>> =
  Object.freeze({
    edge_module_worker: "ModuleWorker/1.0.0",
    edge_worker_bundle: "WorkerBundle/1.0.0",
    edge_static_asset_bundle: "StaticAssetBundle/1.0.0",
    edge_worker_version: "WorkerVersion/1.0.0",
    edge_worker_deployment: "WorkerDeployment/1.0.0",
    edge_worker_endpoint: "WorkerEndpoint/1.0.0",
    edge_worker_custom_domain: "WorkerCustomDomain/1.0.0",
    edge_kv_namespace: "EdgeKVNamespace/1.0.0",
    edge_object_bucket: "ObjectBucket/1.0.0",
    edge_sqlite_database: "SQLiteDatabase/1.0.0",
    edge_sqlite_migration_set: "SQLiteMigrationSet/1.0.0",
    edge_sqlite_migration_application: "SQLiteMigrationApplication/1.0.0",
    edge_at_least_once_queue: "AtLeastOnceQueue/1.0.0",
    edge_queue_consumer: "QueueConsumer/1.0.0",
    edge_worker_cron_trigger: "WorkerCronTrigger/1.0.0",
    edge_durable_workflow: "DurableWorkflow/1.0.0",
    edge_actor_namespace: "ActorNamespace/1.0.0",
    edge_container: "Container/1.0.0",
    edge_container_service: "ContainerService/1.0.0",
    edge_container_image: "ContainerImage/1.0.0",
    edge_container_deployment: "ContainerDeployment/1.0.0",
  });

export const SUPPORTED_EDGE_1_0_1_FORMS: ReadonlySet<string> = new Set([
  "ModuleWorker/1.0.0",
  "WorkerBundle/1.0.0",
  "StaticAssetBundle/1.0.0",
  "WorkerVersion/1.0.0",
  "WorkerDeployment/1.0.0",
  "WorkerEndpoint/1.0.0",
  "EdgeKVNamespace/1.0.0",
  "ObjectBucket/1.0.0",
  "SQLiteDatabase/1.0.0",
  "SQLiteMigrationSet/1.0.0",
  "SQLiteMigrationApplication/1.0.0",
  "AtLeastOnceQueue/1.0.0",
  "QueueConsumer/1.0.0",
  "WorkerCronTrigger/1.0.0",
  "DurableWorkflow/1.0.0",
  "ActorNamespace/1.0.0",
]);

const VOLATILE_CALL_PATTERN = /\b(timestamp|uuid|plantimestamp)\s*\(/gu;
const CONTENT_HASH_CALL_PATTERN =
  /\b(?:sha256|sha512|sha1|md5|filesha256|filesha512|filemd5)\s*\(/u;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/u;
const SHA_VAR_NAME_PATTERN = /(?:^|_)sha(?:256|512)$/u;
const SEMVER_TAG_PATTERN =
  /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?$/u;
const COMMIT_HEX_PATTERN = /^[0-9a-f]{40}$/u;
const MAX_ARTIFACT_URL_BYTES = 8192;
const MAX_MEDIA_TYPE_BYTES = 256;
const MAX_GIT_REF_BYTES = 512;
const MEDIA_TYPE_PATTERN =
  /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*(?:\s*;\s*[^\x00-\x1f\x7f]+)?$/u;
const RETRYABLE_HTTP_STATUSES = new Set([429, 502, 503, 504]);
const MAX_RETRY_AFTER_MS = 5_000;
const ASCII_CONTROL_OR_WHITESPACE = /[\x00-\x1f\x7f\s]/u;
const ASCII_CONTROL = /[\x00-\x1f\x7f]/u;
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

const HARDENED_GIT_FLAGS = [
  "-c",
  "protocol.allow=never",
  "-c",
  "protocol.https.allow=always",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.symlinks=false",
] as const;

export interface CatalogListingTarget {
  readonly id: string;
  readonly git: string;
  readonly path: string;
  readonly ref?: string;
  readonly availability?: "visible" | "in_development" | "hidden";
}

export interface ConformanceViolation {
  readonly code: string;
  readonly message: string;
}

export type ArtifactManifestKind = "worker" | "assets" | "schema";

export interface VerifiedArtifactFile {
  readonly path: string;
  readonly url: string;
  readonly sha256: string;
  readonly mediaType?: string;
  readonly bytes: number;
  readonly status: number;
}

export interface VerifiedArtifactManifest {
  readonly kind: ArtifactManifestKind;
  readonly url: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly status: number;
  readonly files: readonly VerifiedArtifactFile[];
}

export interface ListingConformanceReport {
  readonly id: string;
  readonly git: string;
  readonly modulePath: string;
  readonly resolvedRef: string | null;
  readonly resolvedCommit: string | null;
  readonly ok: boolean;
  readonly tfFileCount: number;
  readonly hasLockfile: boolean;
  readonly edgeProviderVersion: string | null;
  readonly hasTakosumiManifest: boolean;
  readonly isStaticOnly: boolean;
  readonly notFoundHandling: string | null;
  readonly declaredResources: readonly string[];
  readonly declaredForms: readonly string[];
  readonly rotatableResources: readonly string[];
  readonly manifests: readonly VerifiedArtifactManifest[];
  readonly violations: readonly ConformanceViolation[];
}

export interface CatalogConformanceSummary {
  readonly ok: boolean;
  readonly checkedCount: number;
  readonly skippedCount: number;
  readonly listings: readonly ListingConformanceReport[];
}

export interface GitRemoteRef {
  readonly ref: string;
  readonly commit: string;
}

export interface ArtifactVerificationLimits {
  readonly timeoutMs?: number;
  readonly maxManifestBytes?: number;
  readonly maxFileBytes?: number;
  readonly maxAggregateBytes?: number;
  readonly maxFiles?: number;
  readonly maxRetries?: number;
  readonly retryDelayMs?: number;
}

export interface AuditModuleOptions {
  readonly expectedEdgeProviderVersion?: string;
  readonly allowedForms?: ReadonlySet<string>;
}

export interface ArtifactInspectionOptions {
  readonly checkWorkerAssetsGuard?: boolean;
  readonly checkStaticHtmlRoutes?: boolean;
  readonly isStaticOnly?: boolean;
  readonly notFoundHandling?: string | null;
}

export interface ConformanceDependencies {
  readonly resolveGitRefs?: (
    gitUrl: string,
  ) => Promise<readonly GitRemoteRef[]>;
  readonly checkoutSource?: (
    gitUrl: string,
    resolvedRef: string,
    resolvedCommit: string,
  ) => Promise<{ readonly repoDir: string; readonly cleanup: () => void }>;
  readonly fetchImpl?: typeof fetch;
  readonly listingConcurrency?: number;
  readonly artifactConcurrency?: number;
  readonly artifactLimits?: ArtifactVerificationLimits;
  readonly expectedEdgeProviderVersion?: string;
  readonly allowedForms?: ReadonlySet<string>;
  readonly checkWorkerAssetsGuard?: boolean;
  readonly checkStaticHtmlRoutes?: boolean;
  readonly includeInDevelopment?: boolean;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function hardenedGitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_ALLOW_PROTOCOL: "https",
    GIT_TERMINAL_PROMPT: "0",
  };
}

// ---------------------------------------------------------------------------
// Public HTTPS URL, hostname, Git ref, and safe relative path validators
// ---------------------------------------------------------------------------

function validatePublicDnsHostname(
  hostname: string,
  label: string,
): string | null {
  if (!hostname) {
    return `${label} hostname must be a public DNS name`;
  }
  // Explicitly reject trailing dots (FQDN form like "localhost." or
  // "foo.local.") so they can never bypass suffix/dotless checks.
  if (hostname.endsWith(".")) {
    return `${label} hostname must not end with a trailing dot`;
  }
  const normalized = hostname.toLowerCase().replace(/\.+$/u, "");
  if (
    !normalized ||
    normalized.startsWith(".") ||
    normalized.includes("..") ||
    normalized === "localhost" ||
    !normalized.includes(".") ||
    normalized.startsWith("[") ||
    isIP(normalized) !== 0 ||
    RESERVED_HOST_SUFFIXES.some((suffix) => normalized.endsWith(suffix))
  ) {
    return `${label} hostname must be a public DNS name`;
  }
  return null;
}

function validateCanonicalPublicHttpsUrl(
  value: string,
  label: string,
  options: { readonly allowTrailingSlashNormalization?: boolean } = {},
):
  | { readonly ok: true; readonly parsed: URL }
  | { readonly ok: false; readonly message: string } {
  if (typeof value !== "string" || value.length === 0) {
    return { ok: false, message: `${label} must be a non-empty URL` };
  }
  if (value.startsWith("-")) {
    return { ok: false, message: `${label} must not start with "-": ${value}` };
  }
  if (ASCII_CONTROL_OR_WHITESPACE.test(value)) {
    return {
      ok: false,
      message: `${label} must not contain control characters or whitespace: ${value}`,
    };
  }
  if (Buffer.byteLength(value, "utf8") > MAX_ARTIFACT_URL_BYTES) {
    return {
      ok: false,
      message: `${label} exceeds ${MAX_ARTIFACT_URL_BYTES} bytes`,
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return { ok: false, message: `invalid ${label}: ${value}` };
  }
  const canonicalMatches = options.allowTrailingSlashNormalization
    ? parsed.href === value || parsed.href === `${value}/`
    : parsed.href === value;
  if (!canonicalMatches) {
    return { ok: false, message: `${label} must be canonical: ${value}` };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, message: `${label} must use https://: ${value}` };
  }
  if (parsed.port !== "") {
    return {
      ok: false,
      message: `${label} must not specify an explicit port: ${value}`,
    };
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return {
      ok: false,
      message: `${label} must not carry credentials: ${value}`,
    };
  }
  if (
    parsed.search !== "" ||
    parsed.hash !== "" ||
    value.includes("?") ||
    value.includes("#")
  ) {
    return {
      ok: false,
      message: `${label} must not include query or fragment: ${value}`,
    };
  }
  const hostError = validatePublicDnsHostname(parsed.hostname, label);
  if (hostError) {
    return { ok: false, message: `${hostError}: ${value}` };
  }
  return { ok: true, parsed };
}

export function validatePublicHttpsArtifactUrl(value: string): string | null {
  const checked = validateCanonicalPublicHttpsUrl(value, "artifact URL");
  return checked.ok ? null : checked.message;
}

export function validatePublicHttpsGitUrl(value: string): string | null {
  const checked = validateCanonicalPublicHttpsUrl(value, "git URL");
  if (!checked.ok) return checked.message;
  const pathname = checked.parsed.pathname;
  if (
    pathname === "" ||
    pathname === "/" ||
    pathname.split("/").some((segment) => segment === "..")
  ) {
    return `git URL must point to a repository path: ${value}`;
  }
  return null;
}

export function validatePublicHttpsStoreUrl(value: string): string | null {
  const trimmed = typeof value === "string" ? value.trim() : "";
  const checked = validateCanonicalPublicHttpsUrl(trimmed, "store URL", {
    allowTrailingSlashNormalization: true,
  });
  return checked.ok ? null : checked.message;
}

export function validateGitRef(ref: string): string | null {
  if (typeof ref !== "string" || ref.length === 0) {
    return "git ref must be non-empty";
  }
  if (Buffer.byteLength(ref, "utf8") > MAX_GIT_REF_BYTES) {
    return `git ref exceeds ${MAX_GIT_REF_BYTES} bytes`;
  }
  if (ref.startsWith("-")) {
    return `git ref must not start with "-": ${ref}`;
  }
  if (ASCII_CONTROL_OR_WHITESPACE.test(ref)) {
    return `git ref must not contain control characters or whitespace: ${ref}`;
  }
  if (
    ref.startsWith("/") ||
    ref.endsWith("/") ||
    ref.startsWith(".") ||
    ref.endsWith(".") ||
    ref.includes("..") ||
    ref.includes("//") ||
    ref.includes("@{") ||
    /[~^:?*[\\]/u.test(ref)
  ) {
    return `invalid git ref syntax: ${ref}`;
  }
  for (const segment of ref.split("/")) {
    if (
      !segment ||
      segment.startsWith(".") ||
      segment.endsWith(".") ||
      segment.endsWith(".lock")
    ) {
      return `invalid git ref segment "${segment}" in ${ref}`;
    }
  }
  return null;
}

export function parseSafeModulePath(rawPath: string):
  | {
      readonly ok: true;
      readonly path: string;
      readonly segments: readonly string[];
    }
  | { readonly ok: false; readonly message: string } {
  if (typeof rawPath !== "string") {
    return { ok: false, message: "module path must be a string" };
  }
  if (ASCII_CONTROL.test(rawPath)) {
    return {
      ok: false,
      message: `module path must not contain control characters: ${JSON.stringify(rawPath)}`,
    };
  }
  const trimmed = rawPath.trim();
  if (
    trimmed.includes("\\") ||
    trimmed.includes("?") ||
    trimmed.includes("#") ||
    /^[A-Za-z]:/u.test(trimmed) ||
    trimmed.startsWith("/")
  ) {
    return {
      ok: false,
      message: `module path must be a clean relative POSIX path: "${rawPath}"`,
    };
  }
  if (trimmed === "" || trimmed === "." || trimmed === "./") {
    return { ok: true, path: ".", segments: [] };
  }
  const withoutDotPrefix = trimmed.startsWith("./")
    ? trimmed.slice(2)
    : trimmed;
  const withoutTrailingSlash = withoutDotPrefix.replace(/\/+$/u, "");
  if (withoutTrailingSlash === "" || withoutTrailingSlash === ".") {
    return { ok: true, path: ".", segments: [] };
  }
  const segments = withoutTrailingSlash.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") {
      return {
        ok: false,
        message: `module path contains forbidden traversal or empty segment: "${rawPath}"`,
      };
    }
  }
  return { ok: true, path: segments.join("/"), segments };
}

export function validateManifestRelativePath(relPath: string): string | null {
  if (
    typeof relPath !== "string" ||
    !relPath ||
    relPath.startsWith("/") ||
    relPath.endsWith("/") ||
    relPath.includes("\\") ||
    relPath.includes("?") ||
    relPath.includes("#") ||
    ASCII_CONTROL.test(relPath) ||
    /^[A-Za-z]:/u.test(relPath)
  ) {
    return `invalid file path "${String(relPath)}"`;
  }
  for (const segment of relPath.split("/")) {
    if (!segment || segment === "." || segment === "..") {
      return `invalid file path "${relPath}"`;
    }
  }
  return null;
}

export function validateManifestMediaType(mediaType: unknown): string | null {
  if (typeof mediaType !== "string") {
    return `invalid mediaType "${String(mediaType)}"`;
  }
  const trimmed = mediaType.trim();
  if (
    !trimmed ||
    trimmed !== mediaType ||
    Buffer.byteLength(trimmed, "utf8") > MAX_MEDIA_TYPE_BYTES ||
    ASCII_CONTROL.test(trimmed) ||
    !MEDIA_TYPE_PATTERN.test(trimmed)
  ) {
    return `invalid mediaType "${mediaType}"`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Bounded streaming HTTP reader (shared with CLI)
// ---------------------------------------------------------------------------

export interface AggregateByteBudget {
  used: number;
  readonly limit: number;
}

export async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number,
  url: string,
  aggregateBudget?: AggregateByteBudget,
): Promise<
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly message: string }
> {
  const rawLength = response.headers.get("content-length");
  if (rawLength !== null && rawLength.trim() !== "") {
    const declared = Number(rawLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return {
        ok: false,
        message: `${url} exceeds ${maxBytes} byte limit (content-length ${declared})`,
      };
    }
    if (
      aggregateBudget &&
      Number.isFinite(declared) &&
      aggregateBudget.used + declared > aggregateBudget.limit
    ) {
      return {
        ok: false,
        message: `${url} would exceed aggregate ${aggregateBudget.limit} byte manifest limit`,
      };
    }
  }

  let addedToAggregate = 0;
  try {
    if (!response.body) {
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > maxBytes) {
        return {
          ok: false,
          message: `${url} exceeds ${maxBytes} byte limit`,
        };
      }
      if (aggregateBudget) {
        aggregateBudget.used += bytes.byteLength;
        addedToAggregate += bytes.byteLength;
        if (aggregateBudget.used > aggregateBudget.limit) {
          return {
            ok: false,
            message: `${url} exceeds aggregate ${aggregateBudget.limit} byte manifest limit`,
          };
        }
      }
      return { ok: true, bytes };
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          return {
            ok: false,
            message: `${url} exceeds ${maxBytes} byte limit`,
          };
        }
        if (aggregateBudget) {
          aggregateBudget.used += value.byteLength;
          addedToAggregate += value.byteLength;
          if (aggregateBudget.used > aggregateBudget.limit) {
            await reader.cancel();
            return {
              ok: false,
              message: `${url} exceeds aggregate ${aggregateBudget.limit} byte manifest limit`,
            };
          }
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }

    const combined = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { ok: true, bytes: combined };
  } catch (error) {
    if (aggregateBudget && addedToAggregate > 0) {
      aggregateBudget.used = Math.max(
        0,
        aggregateBudget.used - addedToAggregate,
      );
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Check 1: SemVer tag parsing and hardened Git ref resolution / checkout
// ---------------------------------------------------------------------------

interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[] | null;
}

export function parseSemverTag(tag: string): ParsedSemver | null {
  const match = SEMVER_TAG_PATTERN.exec(tag);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split(".") : null,
  };
}

export function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.prerelease === null && b.prerelease === null) return 0;
  if (a.prerelease === null) return 1;
  if (b.prerelease === null) return -1;
  const max = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < max; i += 1) {
    const left = a.prerelease[i];
    const right = b.prerelease[i];
    if (left === right) continue;
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    const leftNum = /^\d+$/u.test(left) ? Number(left) : null;
    const rightNum = /^\d+$/u.test(right) ? Number(right) : null;
    if (leftNum !== null && rightNum !== null) return leftNum - rightNum;
    if (leftNum !== null) return -1;
    if (rightNum !== null) return 1;
    return left < right ? -1 : 1;
  }
  return 0;
}

export function parseLsRemoteOutput(stdout: string): GitRemoteRef[] {
  const refs: GitRemoteRef[] = [];
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/u);
    if (parts.length < 2) continue;
    const [commit, ref] = parts;
    if (commit && ref && COMMIT_HEX_PATTERN.test(commit)) {
      refs.push({ ref, commit });
    }
  }
  return refs;
}

export function selectTargetGitRef(
  refs: readonly GitRemoteRef[],
  explicitRef?: string,
): { readonly ref: string; readonly commit: string } | null {
  const byRef = new Map<string, string>();
  for (const entry of refs) {
    byRef.set(entry.ref, entry.commit);
  }

  const resolveTagCommit = (tagName: string): string | null =>
    byRef.get(`refs/tags/${tagName}^{}`) ??
    byRef.get(`refs/tags/${tagName}`) ??
    null;

  if (explicitRef && explicitRef.trim() !== "") {
    const wanted = explicitRef.trim();
    if (validateGitRef(wanted) !== null) {
      return null;
    }
    if (COMMIT_HEX_PATTERN.test(wanted)) {
      return { ref: wanted, commit: wanted };
    }
    const direct =
      resolveTagCommit(wanted) ??
      byRef.get(`refs/heads/${wanted}`) ??
      byRef.get(wanted);
    return direct ? { ref: wanted, commit: direct } : null;
  }

  // Match Takosumi Dashboard default resolution: highest SemVer tag (preferring
  // peeled commit SHA for annotated tags), falling back to HEAD / main.
  const semverCandidates: {
    readonly tag: string;
    readonly parsed: ParsedSemver;
    readonly commit: string;
  }[] = [];
  const seenTags = new Set<string>();
  for (const entry of refs) {
    if (!entry.ref.startsWith("refs/tags/")) continue;
    const rawName = entry.ref
      .slice("refs/tags/".length)
      .replace(/\^\{\}$/u, "");
    if (seenTags.has(rawName)) continue;
    seenTags.add(rawName);
    const parsed = parseSemverTag(rawName);
    if (!parsed) continue;
    const commit = resolveTagCommit(rawName);
    if (!commit) continue;
    semverCandidates.push({ tag: rawName, parsed, commit });
  }
  if (semverCandidates.length > 0) {
    semverCandidates.sort((a, b) => compareSemver(b.parsed, a.parsed));
    const best = semverCandidates[0]!;
    return { ref: best.tag, commit: best.commit };
  }

  const headCommit = byRef.get("HEAD") ?? byRef.get("refs/heads/main");
  return headCommit ? { ref: "HEAD", commit: headCommit } : null;
}

export async function defaultResolveGitRefs(
  gitUrl: string,
): Promise<readonly GitRemoteRef[]> {
  const urlError = validatePublicHttpsGitUrl(gitUrl);
  if (urlError) {
    throw new Error(urlError);
  }
  const result = spawnSync(
    "git",
    [
      ...HARDENED_GIT_FLAGS,
      "ls-remote",
      "--heads",
      "--tags",
      "--",
      gitUrl,
      "HEAD",
      "refs/heads/*",
      "refs/tags/*",
    ],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30_000,
      env: hardenedGitEnv(),
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `git ls-remote failed for ${gitUrl}: ${(result.stderr ?? "").trim() || `exit ${result.status}`}`,
    );
  }
  return parseLsRemoteOutput(result.stdout ?? "");
}

export async function defaultCheckoutSource(
  gitUrl: string,
  resolvedRef: string,
  resolvedCommit: string,
): Promise<{ readonly repoDir: string; readonly cleanup: () => void }> {
  const urlError = validatePublicHttpsGitUrl(gitUrl);
  if (urlError) {
    throw new Error(urlError);
  }
  const refError = validateGitRef(resolvedRef);
  if (refError) {
    throw new Error(refError);
  }
  if (!COMMIT_HEX_PATTERN.test(resolvedCommit)) {
    throw new Error(`invalid git commit SHA: ${resolvedCommit}`);
  }

  const repoDir = mkdtempSync(join(tmpdir(), "takosumi-conformance-"));
  chmodSync(repoDir, 0o700);
  const cleanup = () => {
    rmSync(repoDir, { recursive: true, force: true });
  };
  try {
    const runGit = (args: readonly string[]) => {
      const res = spawnSync("git", [...HARDENED_GIT_FLAGS, ...args], {
        cwd: repoDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 60_000,
        env: hardenedGitEnv(),
      });
      if (res.error) throw res.error;
      if (res.status !== 0) {
        throw new Error(
          `git ${args.join(" ")} failed: ${(res.stderr ?? "").trim() || `exit ${res.status}`}`,
        );
      }
      return res.stdout ?? "";
    };
    runGit(["init", "--quiet"]);
    runGit(["remote", "add", "--", "origin", gitUrl]);
    // Fetch by exact commit when server supports uploadpack.allowReachableSHA1InWant,
    // otherwise fetch the resolved tag/ref and verify HEAD matches resolvedCommit.
    try {
      runGit(["fetch", "--quiet", "--depth=1", "--", "origin", resolvedCommit]);
    } catch {
      runGit(["fetch", "--quiet", "--depth=1", "--", "origin", resolvedRef]);
    }
    runGit(["checkout", "--quiet", "--detach", "FETCH_HEAD"]);
    const head = runGit(["rev-parse", "HEAD"]).trim();
    if (head !== resolvedCommit) {
      throw new Error(
        `checked out commit ${head} does not match resolved commit ${resolvedCommit} for ${resolvedRef}`,
      );
    }
    return { repoDir, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Checks 2, 3, 4: Linear-time state-stack HCL lexer & block-scoped parser
// ---------------------------------------------------------------------------

type HclLexState =
  | { readonly kind: "code" }
  | { readonly kind: "quoted" }
  | {
      readonly kind: "heredoc";
      readonly marker: string;
      readonly indented: boolean;
      atLineStart: boolean;
    }
  | { readonly kind: "interp"; braceDepth: number };

function matchHeredocStart(
  source: string,
  index: number,
): {
  readonly marker: string;
  readonly indented: boolean;
  readonly nextIndex: number;
} | null {
  if (source[index] !== "<" || source[index + 1] !== "<") return null;
  let pos = index + 2;
  let indented = false;
  if (source[pos] === "-") {
    indented = true;
    pos += 1;
  }
  const markerStart = pos;
  if (pos >= source.length || !/[A-Za-z_]/u.test(source[pos]!)) return null;
  pos += 1;
  while (pos < source.length && /[A-Za-z0-9_-]/u.test(source[pos]!)) {
    pos += 1;
  }
  const marker = source.slice(markerStart, pos);
  if (source[pos] === "\r" && source[pos + 1] === "\n") {
    return { marker, indented, nextIndex: pos + 2 };
  }
  if (source[pos] === "\n") {
    return { marker, indented, nextIndex: pos + 1 };
  }
  return null;
}

function matchHeredocEnd(
  source: string,
  index: number,
  marker: string,
  indented: boolean,
): number | null {
  let pos = index;
  if (indented) {
    while (
      pos < source.length &&
      (source[pos] === " " || source[pos] === "\t")
    ) {
      pos += 1;
    }
  }
  if (!source.startsWith(marker, pos)) return null;
  const after = pos + marker.length;
  if (after === source.length) return after;
  if (source[after] === "\n") return after;
  if (source[after] === "\r" && source[after + 1] === "\n") return after + 1;
  return null;
}

/**
 * Strips `#` / `//` line comments and `/* ... *\/` block comments in linear
 * time using a full HCL2 state stack covering quoted strings, arbitrarily
 * nested `${...}` / `%{...}` templates (including nested quoted strings like
 * `"${replace(var.app_url, "https://", "")}"`), `$$` / `%%` escaped template
 * introducers, and `<<EOF` / `<<-EOF` heredocs.
 */
export function stripHclComments(source: string): string {
  const out: string[] = [];
  const stack: HclLexState[] = [{ kind: "code" }];
  let i = 0;

  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];
    const top = stack[stack.length - 1]!;

    if (top.kind === "quoted") {
      if (ch === "\\" && i + 1 < source.length) {
        out.push(source.slice(i, i + 2));
        i += 2;
        continue;
      }
      if (
        (ch === "$" && next === "$" && source[i + 2] === "{") ||
        (ch === "%" && next === "%" && source[i + 2] === "{")
      ) {
        out.push(source.slice(i, i + 3));
        i += 3;
        continue;
      }
      if ((ch === "$" || ch === "%") && next === "{") {
        out.push(source.slice(i, i + 2));
        stack.push({ kind: "interp", braceDepth: 1 });
        i += 2;
        continue;
      }
      out.push(ch);
      if (ch === '"') {
        stack.pop();
      }
      i += 1;
      continue;
    }

    if (top.kind === "heredoc") {
      if (top.atLineStart) {
        const endPos = matchHeredocEnd(source, i, top.marker, top.indented);
        if (endPos !== null) {
          out.push(source.slice(i, endPos));
          stack.pop();
          i = endPos;
          continue;
        }
      }
      if (
        (ch === "$" && next === "$" && source[i + 2] === "{") ||
        (ch === "%" && next === "%" && source[i + 2] === "{")
      ) {
        out.push(source.slice(i, i + 3));
        top.atLineStart = false;
        i += 3;
        continue;
      }
      if ((ch === "$" || ch === "%") && next === "{") {
        out.push(source.slice(i, i + 2));
        top.atLineStart = false;
        stack.push({ kind: "interp", braceDepth: 1 });
        i += 2;
        continue;
      }
      out.push(ch);
      top.atLineStart = ch === "\n";
      i += 1;
      continue;
    }

    // "code" or "interp" state
    if (ch === "#" || (ch === "/" && next === "/")) {
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (
        i < source.length &&
        !(source[i] === "*" && source[i + 1] === "/")
      ) {
        if (source[i] === "\n") out.push("\n");
        i += 1;
      }
      if (i < source.length) i += 2;
      out.push(" ");
      continue;
    }
    if (ch === '"') {
      out.push('"');
      stack.push({ kind: "quoted" });
      i += 1;
      continue;
    }
    const hd = matchHeredocStart(source, i);
    if (hd) {
      out.push(source.slice(i, hd.nextIndex));
      stack.push({
        kind: "heredoc",
        marker: hd.marker,
        indented: hd.indented,
        atLineStart: true,
      });
      i = hd.nextIndex;
      continue;
    }
    if (top.kind === "interp") {
      if (ch === "{") {
        top.braceDepth += 1;
      } else if (ch === "}") {
        top.braceDepth -= 1;
        if (top.braceDepth === 0) {
          stack.pop();
        }
      }
    }
    out.push(ch);
    i += 1;
  }
  return out.join("");
}

/**
 * Extracts only executable HCL expression text (stripping comments and literal
 * string/heredoc contents outside `${...}` and `%{...}` template regions, while
 * respecting `$$` / `%%` escaped template introducers and arbitrary nesting).
 */
export function extractHclExecutableCode(source: string): string {
  const out: string[] = [];
  const stack: HclLexState[] = [{ kind: "code" }];
  let i = 0;

  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];
    const top = stack[stack.length - 1]!;

    if (top.kind === "quoted") {
      if (ch === "\\" && i + 1 < source.length) {
        i += 2;
        continue;
      }
      if (
        (ch === "$" && next === "$" && source[i + 2] === "{") ||
        (ch === "%" && next === "%" && source[i + 2] === "{")
      ) {
        i += 3;
        continue;
      }
      if ((ch === "$" || ch === "%") && next === "{") {
        out.push(" ");
        stack.push({ kind: "interp", braceDepth: 1 });
        i += 2;
        continue;
      }
      if (ch === '"') {
        out.push(" ");
        stack.pop();
      }
      i += 1;
      continue;
    }

    if (top.kind === "heredoc") {
      if (top.atLineStart) {
        const endPos = matchHeredocEnd(source, i, top.marker, top.indented);
        if (endPos !== null) {
          out.push(" ");
          stack.pop();
          i = endPos;
          continue;
        }
      }
      if (
        (ch === "$" && next === "$" && source[i + 2] === "{") ||
        (ch === "%" && next === "%" && source[i + 2] === "{")
      ) {
        top.atLineStart = false;
        i += 3;
        continue;
      }
      if ((ch === "$" || ch === "%") && next === "{") {
        out.push(" ");
        top.atLineStart = false;
        stack.push({ kind: "interp", braceDepth: 1 });
        i += 2;
        continue;
      }
      if (ch === "\n") {
        out.push("\n");
        top.atLineStart = true;
      } else {
        top.atLineStart = false;
      }
      i += 1;
      continue;
    }

    // "code" or "interp" state
    if (ch === "#" || (ch === "/" && next === "/")) {
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (
        i < source.length &&
        !(source[i] === "*" && source[i + 1] === "/")
      ) {
        if (source[i] === "\n") out.push("\n");
        i += 1;
      }
      if (i < source.length) i += 2;
      out.push(" ");
      continue;
    }
    if (ch === '"') {
      out.push(" ");
      stack.push({ kind: "quoted" });
      i += 1;
      continue;
    }
    const hd = matchHeredocStart(source, i);
    if (hd) {
      out.push(" ");
      stack.push({
        kind: "heredoc",
        marker: hd.marker,
        indented: hd.indented,
        atLineStart: true,
      });
      i = hd.nextIndex;
      continue;
    }
    if (top.kind === "interp") {
      if (ch === "{") {
        top.braceDepth += 1;
        out.push(ch);
        i += 1;
        continue;
      }
      if (ch === "}") {
        top.braceDepth -= 1;
        if (top.braceDepth === 0) {
          stack.pop();
          out.push(" ");
        } else {
          out.push(ch);
        }
        i += 1;
        continue;
      }
    }
    out.push(ch);
    i += 1;
  }
  return out.join("");
}

/**
 * Advances one lexer step through a state stack on already-comment-stripped
 * HCL source, returning the next index. Returns `null` if the current character
 * is a normal top-level `"code"` character for the caller to interpret.
 */
function stepHclLexStack(
  source: string,
  index: number,
  stack: HclLexState[],
): number | null {
  const ch = source[index]!;
  const next = source[index + 1];
  const top = stack[stack.length - 1]!;

  if (top.kind === "quoted") {
    if (ch === "\\" && index + 1 < source.length) return index + 2;
    if (
      (ch === "$" && next === "$" && source[index + 2] === "{") ||
      (ch === "%" && next === "%" && source[index + 2] === "{")
    ) {
      return index + 3;
    }
    if ((ch === "$" || ch === "%") && next === "{") {
      stack.push({ kind: "interp", braceDepth: 1 });
      return index + 2;
    }
    if (ch === '"') {
      stack.pop();
    }
    return index + 1;
  }

  if (top.kind === "heredoc") {
    if (top.atLineStart) {
      const endPos = matchHeredocEnd(source, index, top.marker, top.indented);
      if (endPos !== null) {
        stack.pop();
        return endPos;
      }
    }
    if (
      (ch === "$" && next === "$" && source[index + 2] === "{") ||
      (ch === "%" && next === "%" && source[index + 2] === "{")
    ) {
      top.atLineStart = false;
      return index + 3;
    }
    if ((ch === "$" || ch === "%") && next === "{") {
      top.atLineStart = false;
      stack.push({ kind: "interp", braceDepth: 1 });
      return index + 2;
    }
    top.atLineStart = ch === "\n";
    return index + 1;
  }

  // "code" or "interp"
  if (ch === '"') {
    stack.push({ kind: "quoted" });
    return index + 1;
  }
  const hd = matchHeredocStart(source, index);
  if (hd) {
    stack.push({
      kind: "heredoc",
      marker: hd.marker,
      indented: hd.indented,
      atLineStart: true,
    });
    return hd.nextIndex;
  }
  if (top.kind === "interp") {
    if (ch === "{") {
      top.braceDepth += 1;
    } else if (ch === "}") {
      top.braceDepth -= 1;
      if (top.braceDepth === 0) {
        stack.pop();
      }
    }
    return index + 1;
  }

  return null;
}

function readBalancedBlock(
  source: string,
  openBraceIndex: number,
): { readonly body: string; readonly endIndex: number } {
  const stack: HclLexState[] = [{ kind: "code" }];
  let depth = 1;
  let i = openBraceIndex + 1;

  while (i < source.length) {
    const stepped = stepHclLexStack(source, i, stack);
    if (stepped !== null) {
      i = stepped;
      continue;
    }
    const ch = source[i]!;
    if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return {
          body: source.slice(openBraceIndex + 1, i),
          endIndex: i,
        };
      }
    }
    i += 1;
  }
  throw new Error("unbalanced HCL block");
}

type HclBlockItem =
  | {
      readonly kind: "block";
      readonly type: string;
      readonly labels: readonly string[];
      readonly body: string;
    }
  | {
      readonly kind: "attr";
      readonly key: string;
      readonly value: string;
    };

const IDENT_STICKY = /[A-Za-z_][A-Za-z0-9_-]*/uy;

function parseHclStringLiteral(expr: string | undefined): string | null {
  if (!expr) return null;
  const trimmed = expr.trim();
  if (
    trimmed.length < 2 ||
    !trimmed.startsWith('"') ||
    !trimmed.endsWith('"')
  ) {
    return null;
  }
  let out = "";
  let i = 1;
  const limit = trimmed.length - 1;
  while (i < limit) {
    const ch = trimmed[i]!;
    const next = trimmed[i + 1];
    if (ch === "\\") {
      if (i + 1 >= limit) return null;
      if (next === '"') out += '"';
      else if (next === "\\") out += "\\";
      else if (next === "n") out += "\n";
      else if (next === "r") out += "\r";
      else if (next === "t") out += "\t";
      else out += next!;
      i += 2;
      continue;
    }
    if (ch === '"') {
      // Unescaped quote before the end means this is not a single string literal.
      return null;
    }
    if (
      (ch === "$" && next === "$" && trimmed[i + 2] === "{") ||
      (ch === "%" && next === "%" && trimmed[i + 2] === "{")
    ) {
      out += ch === "$" ? "${" : "%{";
      i += 3;
      continue;
    }
    if ((ch === "$" || ch === "%") && next === "{") {
      // Dynamic interpolation/directive is not a static literal string.
      return null;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Parses direct child blocks and top-level attribute assignments inside an
 * already-comment-stripped HCL file or block body in linear time.
 */
function scanHclBlockItems(cleanSource: string): HclBlockItem[] {
  const items: HclBlockItem[] = [];
  let i = 0;

  const skipHorizontalSpace = (pos: number): number => {
    while (
      pos < cleanSource.length &&
      (cleanSource[pos] === " " || cleanSource[pos] === "\t")
    ) {
      pos += 1;
    }
    return pos;
  };

  while (i < cleanSource.length) {
    while (i < cleanSource.length && /\s/u.test(cleanSource[i]!)) i += 1;
    if (i >= cleanSource.length) break;

    IDENT_STICKY.lastIndex = i;
    const identMatch = IDENT_STICKY.exec(cleanSource);
    if (!identMatch) {
      const nl = cleanSource.indexOf("\n", i);
      if (nl === -1) break;
      i = nl + 1;
      continue;
    }
    const ident = identMatch[0];
    let j = skipHorizontalSpace(i + ident.length);

    // Top-level attribute assignment: `key = <expr>`
    if (cleanSource[j] === "=" && cleanSource[j + 1] !== "=") {
      const exprStart = skipHorizontalSpace(j + 1);
      const stack: HclLexState[] = [{ kind: "code" }];
      let brace = 0;
      let paren = 0;
      let bracket = 0;
      let k = exprStart;

      while (k < cleanSource.length) {
        const stepped = stepHclLexStack(cleanSource, k, stack);
        if (stepped !== null) {
          k = stepped;
          continue;
        }
        const ch = cleanSource[k]!;
        if (ch === "{") brace += 1;
        else if (ch === "}") {
          if (brace === 0 && paren === 0 && bracket === 0) break;
          brace -= 1;
        } else if (ch === "(") paren += 1;
        else if (ch === ")") paren = Math.max(0, paren - 1);
        else if (ch === "[") bracket += 1;
        else if (ch === "]") bracket = Math.max(0, bracket - 1);
        else if (ch === "\n" && brace === 0 && paren === 0 && bracket === 0) {
          break;
        }
        k += 1;
      }

      items.push({
        kind: "attr",
        key: ident,
        value: cleanSource.slice(exprStart, k).trim(),
      });
      i = k < cleanSource.length && cleanSource[k] === "\n" ? k + 1 : k;
      continue;
    }

    // Direct child block: `<type> ("label" | ident)* { ... }`
    const labels: string[] = [];
    let validHeader = true;
    while (j < cleanSource.length && cleanSource[j] !== "{") {
      const ch = cleanSource[j]!;
      if (ch === '"') {
        const labelStart = j;
        j += 1;
        let escaped = false;
        while (j < cleanSource.length) {
          const lc = cleanSource[j]!;
          if (escaped) {
            escaped = false;
          } else if (lc === "\\") {
            escaped = true;
          } else if (lc === '"') {
            j += 1;
            break;
          }
          j += 1;
        }
        const decoded = parseHclStringLiteral(cleanSource.slice(labelStart, j));
        if (decoded === null) {
          validHeader = false;
          break;
        }
        labels.push(decoded);
        j = skipHorizontalSpace(j);
        continue;
      }
      IDENT_STICKY.lastIndex = j;
      const bareLabel = IDENT_STICKY.exec(cleanSource);
      if (bareLabel) {
        labels.push(bareLabel[0]);
        j = skipHorizontalSpace(j + bareLabel[0].length);
        continue;
      }
      validHeader = false;
      break;
    }

    if (validHeader && cleanSource[j] === "{") {
      const { body, endIndex } = readBalancedBlock(cleanSource, j);
      items.push({
        kind: "block",
        type: ident,
        labels,
        body,
      });
      i = endIndex + 1;
      continue;
    }

    const nl = cleanSource.indexOf("\n", i);
    if (nl === -1) break;
    i = nl + 1;
  }

  return items;
}

/**
 * Parses top-level `key = <expr>` assignments inside an HCL block (skipping
 * comments, strings, heredocs, and nested blocks).
 */
export function parseHclAssignments(blockBody: string): Map<string, string> {
  const assignments = new Map<string, string>();
  const clean = stripHclComments(blockBody);
  for (const item of scanHclBlockItems(clean)) {
    if (item.kind === "attr") {
      assignments.set(item.key, item.value);
    }
  }
  return assignments;
}

/**
 * Extracts ONLY direct child `lifecycle { ... }` blocks from a `resource`
 * block body (ignoring strings, heredocs, comments, and other nested blocks).
 */
export function extractLifecycleBlocks(resourceBody: string): string[] {
  const clean = stripHclComments(resourceBody);
  const blocks: string[] = [];
  for (const item of scanHclBlockItems(clean)) {
    if (
      item.kind === "block" &&
      item.type === "lifecycle" &&
      item.labels.length === 0
    ) {
      blocks.push(item.body);
    }
  }
  return blocks;
}

interface ParsedResource {
  readonly type: string;
  readonly name: string;
  readonly body: string;
  readonly file: string;
}

interface ParsedOutput {
  readonly name: string;
  readonly sensitive: boolean;
  readonly ephemeral: boolean;
}

interface ParsedVariable {
  readonly name: string;
  readonly defaultString: string | null;
}

interface ParsedModuleCall {
  readonly name: string;
  readonly source: string | null;
  readonly file: string;
}

function parseTopLevelHcl(
  files: readonly { readonly file: string; readonly source: string }[],
): {
  readonly resources: ParsedResource[];
  readonly outputs: Map<string, ParsedOutput>;
  readonly variables: Map<string, ParsedVariable>;
  readonly locals: Map<string, string>;
  readonly modules: ParsedModuleCall[];
} {
  const resources: ParsedResource[] = [];
  const outputs = new Map<string, ParsedOutput>();
  const variables = new Map<string, ParsedVariable>();
  const locals = new Map<string, string>();
  const modules: ParsedModuleCall[] = [];

  for (const { file, source } of files) {
    const clean = stripHclComments(source);
    for (const item of scanHclBlockItems(clean)) {
      if (item.kind !== "block") continue;

      if (item.type === "resource" && item.labels.length === 2) {
        resources.push({
          type: item.labels[0]!,
          name: item.labels[1]!,
          body: item.body,
          file,
        });
        continue;
      }

      if (item.type === "module" && item.labels.length === 1) {
        const attrs = parseHclAssignments(item.body);
        modules.push({
          name: item.labels[0]!,
          source: parseHclStringLiteral(attrs.get("source")),
          file,
        });
        continue;
      }

      if (item.type === "output" && item.labels.length === 1) {
        const attrs = parseHclAssignments(item.body);
        const outputName = item.labels[0]!;
        outputs.set(outputName, {
          name: outputName,
          sensitive: attrs.get("sensitive") === "true",
          ephemeral: attrs.get("ephemeral") === "true",
        });
        continue;
      }

      if (item.type === "variable" && item.labels.length === 1) {
        const attrs = parseHclAssignments(item.body);
        const varName = item.labels[0]!;
        variables.set(varName, {
          name: varName,
          defaultString: parseHclStringLiteral(attrs.get("default")),
        });
        continue;
      }

      if (item.type === "locals" && item.labels.length === 0) {
        for (const [k, expr] of parseHclAssignments(item.body)) {
          locals.set(k, expr);
        }
      }
    }
  }
  return { resources, outputs, variables, locals, modules };
}

/**
 * Parses `provider "<address>" { version = "<semver>" }` blocks from an
 * OpenTofu/Terraform `.terraform.lock.hcl` file using the linear-time HCL
 * block scanner.
 */
export function parseLockfileProviders(
  lockfileSource: string,
): ReadonlyMap<string, string> {
  const providers = new Map<string, string>();
  const clean = stripHclComments(lockfileSource);
  for (const item of scanHclBlockItems(clean)) {
    if (item.kind !== "block") continue;
    if (item.type !== "provider" || item.labels.length !== 1) continue;
    const providerAddress = item.labels[0]!;
    const attrs = parseHclAssignments(item.body);
    const version = parseHclStringLiteral(attrs.get("version"));
    if (version) {
      providers.set(providerAddress, version);
    }
  }
  return providers;
}

export function extractEdgeProviderVersion(
  lockfileSource: string,
): string | null {
  const providers = parseLockfileProviders(lockfileSource);
  for (const [address, version] of providers) {
    const normalized = address.toLowerCase();
    if (
      normalized === "takos-inc/edge" ||
      normalized.endsWith("/takos-inc/edge")
    ) {
      return version;
    }
  }
  return null;
}

/**
 * Detects unguarded `*.ASSETS.fetch(...)` calls inside a compiled Worker JS
 * bundle (the Homer 500 failure mode on hosts that do not inject an `ASSETS`
 * binding). Recognizes optional chaining (`?.fetch`), inline ternary / `&&` /
 * `typeof` / `in` checks, enclosing `if (...ASSETS...) { ... }` blocks, and
 * same-block early-return guards (`if (!env.ASSETS) return ...`).
 */
export function detectUnguardedAssetsFetch(jsSource: string): string[] {
  const unguarded: string[] = [];
  const callRe = /(?:^|[^\w$])([A-Za-z_$][\w$.]*\bASSETS)(\?)?\.fetch\s*\(/gu;
  for (const match of jsSource.matchAll(callRe)) {
    if (match[2] === "?") continue;
    const matchIndex = match.index ?? 0;
    const immediateStart = Math.max(0, matchIndex - 120);
    const immediatePrefix = jsSource.slice(
      immediateStart,
      matchIndex + match[0].length,
    );
    if (
      /\bASSETS\s*\?(?![.=])/u.test(immediatePrefix) ||
      /\bASSETS\s*&&/u.test(immediatePrefix) ||
      /typeof\s+[\w$.]*ASSETS\b/u.test(immediatePrefix) ||
      /["']ASSETS["']\s+in\b/u.test(immediatePrefix) ||
      /\bif\s*\([^()]*\bASSETS\b[^()]*\)\s*(?:return\s+)?(?:await\s+)?[\w$.]*ASSETS\.fetch\s*\(/u.test(
        immediatePrefix,
      )
    ) {
      continue;
    }

    const scanStart = Math.max(0, matchIndex - 2048);
    let depth = 0;
    let guarded = false;
    let enclosingBlockStart = scanStart;
    for (let pos = matchIndex - 1; pos >= scanStart; pos -= 1) {
      const ch = jsSource[pos]!;
      if (ch === "}") {
        depth += 1;
      } else if (ch === "{") {
        if (depth === 0) {
          if (enclosingBlockStart === scanStart) {
            enclosingBlockStart = pos + 1;
          }
          const headerSlice = jsSource.slice(Math.max(0, pos - 160), pos);
          if (/\bif\s*\([^()]*\bASSETS\b[^()]*\)\s*$/u.test(headerSlice)) {
            guarded = true;
            break;
          }
        } else {
          depth -= 1;
        }
      }
    }
    if (!guarded) {
      const sameBlockPrefix = jsSource.slice(enclosingBlockStart, matchIndex);
      if (
        /\bif\s*\(\s*!\s*[\w$.]*ASSETS\b[^()]*\)\s*(?:\{[^}]*\b(?:return|throw)\b[^}]*\}|(?:return|throw)\b)/u.test(
          sameBlockPrefix,
        )
      ) {
        guarded = true;
      }
    }
    if (guarded) continue;
    const snippet = jsSource
      .slice(
        Math.max(0, matchIndex - 40),
        Math.min(jsSource.length, matchIndex + 60),
      )
      .replace(/\s+/gu, " ")
      .trim();
    unguarded.push(snippet);
  }
  return unguarded;
}

/**
 * Inspects a static-only `assets-manifest.json` file list together with
 * `index.html` to find extensionless HTML routes (like `/editor` for
 * `editor.html`) that are linked directly in `index.html` without `.html`
 * while missing clean-URL entries in `assets-manifest.json` (the JSON Crack
 * SPA-fallback bug).
 */
export function detectMissingExtensionlessHtmlRoutes(
  assetPaths: readonly string[],
  indexHtml: string,
): {
  readonly candidates: readonly string[];
  readonly brokenCleanRoutes: readonly string[];
} {
  const pathSet = new Set(assetPaths);
  const candidates: string[] = [];
  const brokenCleanRoutes: string[] = [];
  for (const relPath of [...assetPaths].sort()) {
    if (!relPath.endsWith(".html")) continue;
    const base = relPath.split("/").pop() ?? "";
    if (base === "index.html" || base === "404.html" || base === "200.html") {
      continue;
    }
    const clean = relPath.slice(0, -".html".length);
    if (pathSet.has(clean)) continue;
    candidates.push(clean);
    const escaped = clean.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    const linkedClean = new RegExp(
      `(?:href|action|to)\\s*=\\s*["']/${escaped}(?:[?#][^"']*)?["']`,
      "u",
    ).test(indexHtml);
    const linkedWithHtml = indexHtml.includes(`${clean}.html`);
    if (linkedClean && !linkedWithHtml) {
      brokenCleanRoutes.push(clean);
    }
  }
  return { candidates, brokenCleanRoutes };
}

function isExpressionContentAddressed(
  expr: string,
  locals: ReadonlyMap<string, string>,
  variables: ReadonlyMap<string, ParsedVariable>,
  visited = new Set<string>(),
): boolean {
  if (CONTENT_HASH_CALL_PATTERN.test(expr)) return true;

  for (const match of expr.matchAll(/\bvar\.([A-Za-z_][A-Za-z0-9_-]*)\b/gu)) {
    const varName = match[1]!;
    const decl = variables.get(varName);
    if (!decl) continue;
    if (
      decl.defaultString !== null &&
      SHA256_HEX_PATTERN.test(decl.defaultString)
    ) {
      return true;
    }
    if (decl.defaultString === null && SHA_VAR_NAME_PATTERN.test(decl.name)) {
      return true;
    }
  }

  for (const match of expr.matchAll(/\blocal\.([A-Za-z_][A-Za-z0-9_-]*)\b/gu)) {
    const refName = match[1]!;
    if (visited.has(refName)) continue;
    visited.add(refName);
    const targetExpr = locals.get(refName);
    if (
      targetExpr &&
      isExpressionContentAddressed(targetExpr, locals, variables, visited)
    ) {
      return true;
    }
  }
  return false;
}

function collectManifestOutputReferences(
  node: unknown,
  refs: {
    readonly kind: "outputName" | "originOutput";
    readonly name: string;
  }[],
): void {
  if (node === null || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) collectManifestOutputReferences(item, refs);
    return;
  }
  const obj = node as Record<string, unknown>;
  if (typeof obj.outputName === "string" && obj.outputName.trim() !== "") {
    refs.push({ kind: "outputName", name: obj.outputName.trim() });
  }
  if (typeof obj.originOutput === "string" && obj.originOutput.trim() !== "") {
    refs.push({ kind: "originOutput", name: obj.originOutput.trim() });
  }
  for (const value of Object.values(obj)) {
    collectManifestOutputReferences(value, refs);
  }
}

// ---------------------------------------------------------------------------
// Containment & symlink-free filesystem resolution
// ---------------------------------------------------------------------------

function resolveContainedPathNoSymlink(
  repoReal: string,
  repoDir: string,
  segments: readonly string[],
  expectedKind: "file" | "directory",
):
  | { readonly ok: true; readonly fullPath: string; readonly realPath: string }
  | {
      readonly ok: false;
      readonly code: "missing" | "symlink" | "escape" | "wrong_type";
      readonly message: string;
    } {
  let current = resolve(repoDir);
  if (segments.length === 0) {
    try {
      const st = statSync(current);
      if (!st.isDirectory()) {
        return {
          ok: false,
          code: "wrong_type",
          message: `repository root "${repoDir}" is not a directory`,
        };
      }
      const targetReal = realpathSync(current);
      if (targetReal !== repoReal) {
        return {
          ok: false,
          code: "escape",
          message: `repository root "${repoDir}" escaped containment`,
        };
      }
      return { ok: true, fullPath: current, realPath: targetReal };
    } catch {
      return {
        ok: false,
        code: "missing",
        message: `repository root "${repoDir}" does not exist`,
      };
    }
  }

  for (let idx = 0; idx < segments.length; idx += 1) {
    const segment = segments[idx]!;
    current = join(current, segment);
    let st;
    try {
      st = lstatSync(current);
    } catch {
      return {
        ok: false,
        code: "missing",
        message: `path "${segments.join("/")}" does not exist`,
      };
    }
    if (st.isSymbolicLink()) {
      return {
        ok: false,
        code: "symlink",
        message: `symlink is not allowed in checked-out repository: "${segments.slice(0, idx + 1).join("/")}"`,
      };
    }
    const isLast = idx === segments.length - 1;
    if (!isLast && !st.isDirectory()) {
      return {
        ok: false,
        code: "wrong_type",
        message: `expected directory at "${segments.slice(0, idx + 1).join("/")}"`,
      };
    }
    if (isLast) {
      if (expectedKind === "directory" && !st.isDirectory()) {
        return {
          ok: false,
          code: "wrong_type",
          message: `expected directory at "${segments.join("/")}"`,
        };
      }
      if (expectedKind === "file" && !st.isFile()) {
        return {
          ok: false,
          code: "wrong_type",
          message: `expected regular file at "${segments.join("/")}"`,
        };
      }
    }
  }

  const targetReal = realpathSync(current);
  const containmentPrefix = repoReal.endsWith(sep)
    ? repoReal
    : `${repoReal}${sep}`;
  if (targetReal !== repoReal && !targetReal.startsWith(containmentPrefix)) {
    return {
      ok: false,
      code: "escape",
      message: `resolved path "${segments.join("/")}" escapes checked-out repository`,
    };
  }
  return { ok: true, fullPath: current, realPath: targetReal };
}

export interface ModuleAuditResult {
  readonly tfFileCount: number;
  readonly hasLockfile: boolean;
  readonly edgeProviderVersion: string | null;
  readonly hasTakosumiManifest: boolean;
  readonly isStaticOnly: boolean;
  readonly notFoundHandling: string | null;
  readonly declaredResources: readonly string[];
  readonly declaredForms: readonly string[];
  readonly rotatableResources: readonly string[];
  readonly artifactPins: readonly {
    readonly kind: ArtifactManifestKind;
    readonly url: string;
    readonly sha256: string;
  }[];
  readonly violations: readonly ConformanceViolation[];
}

function resolveRelativeModuleSegments(
  baseSegments: readonly string[],
  rawSource: string,
): readonly string[] | null {
  if (
    typeof rawSource !== "string" ||
    (!rawSource.startsWith("./") && !rawSource.startsWith("../")) ||
    rawSource.includes("\\") ||
    ASCII_CONTROL.test(rawSource)
  ) {
    return null;
  }
  const combined = [...baseSegments];
  for (const part of rawSource.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (combined.length === 0) return null;
      combined.pop();
    } else {
      combined.push(part);
    }
  }
  return combined;
}

export function auditModuleDirectory(
  repoDir: string,
  rawModulePath: string,
  options: AuditModuleOptions = {},
): ModuleAuditResult {
  const violations: ConformanceViolation[] = [];
  const emptyAudit = (
    tfFileCount = 0,
    hasLockfile = false,
    edgeProviderVersion: string | null = null,
  ): ModuleAuditResult => ({
    tfFileCount,
    hasLockfile,
    edgeProviderVersion,
    hasTakosumiManifest: false,
    isStaticOnly: false,
    notFoundHandling: null,
    declaredResources: [],
    declaredForms: [],
    rotatableResources: [],
    artifactPins: [],
    violations,
  });

  const parsedPath = parseSafeModulePath(rawModulePath);
  if (!parsedPath.ok) {
    violations.push({
      code: "invalid_module_path",
      message: parsedPath.message,
    });
    return emptyAudit();
  }
  const modulePath = parsedPath.path;

  let repoReal: string;
  try {
    repoReal = realpathSync(repoDir);
  } catch {
    violations.push({
      code: "module_dir_missing",
      message: `checked-out repository directory "${repoDir}" does not exist`,
    });
    return emptyAudit();
  }

  const moduleDirCheck = resolveContainedPathNoSymlink(
    repoReal,
    repoDir,
    parsedPath.segments,
    "directory",
  );
  if (!moduleDirCheck.ok) {
    violations.push({
      code:
        moduleDirCheck.code === "symlink" || moduleDirCheck.code === "escape"
          ? "symlink_not_allowed"
          : "module_dir_missing",
      message:
        moduleDirCheck.code === "missing" ||
        moduleDirCheck.code === "wrong_type"
          ? `module directory "${modulePath}" does not exist in checked-out repository`
          : moduleDirCheck.message,
    });
    return emptyAudit();
  }
  const moduleDir = moduleDirCheck.realPath;

  const entries = readdirSync(moduleDir);
  const tfNames = entries.filter((name) => name.endsWith(".tf")).sort();
  if (tfNames.length === 0) {
    violations.push({
      code: "missing_tf_files",
      message: `module "${modulePath}" contains no .tf files`,
    });
  }

  const lockCheck = resolveContainedPathNoSymlink(
    repoReal,
    repoDir,
    [...parsedPath.segments, ".terraform.lock.hcl"],
    "file",
  );
  let hasLockfile = false;
  let edgeProviderVersion: string | null = null;
  if (!lockCheck.ok) {
    if (lockCheck.code === "symlink" || lockCheck.code === "escape") {
      violations.push({
        code: "symlink_not_allowed",
        message: lockCheck.message,
      });
    }
    violations.push({
      code: "missing_terraform_lockfile",
      message: `module "${modulePath}" is missing a non-empty .terraform.lock.hcl`,
    });
  } else {
    const lockSource = readFileSync(lockCheck.realPath, "utf8");
    hasLockfile = lockSource.trim().length > 0;
    if (!hasLockfile) {
      violations.push({
        code: "missing_terraform_lockfile",
        message: `module "${modulePath}" is missing a non-empty .terraform.lock.hcl`,
      });
    } else {
      edgeProviderVersion = extractEdgeProviderVersion(lockSource);
      if (options.expectedEdgeProviderVersion) {
        if (!edgeProviderVersion) {
          violations.push({
            code: "missing_edge_provider_pin",
            message: `module "${modulePath}" .terraform.lock.hcl does not pin provider takos-inc/edge (expected ${options.expectedEdgeProviderVersion})`,
          });
        } else if (
          edgeProviderVersion !== options.expectedEdgeProviderVersion
        ) {
          violations.push({
            code: "edge_provider_version_mismatch",
            message: `module "${modulePath}" pins takos-inc/edge ${edgeProviderVersion}, expected ${options.expectedEdgeProviderVersion}`,
          });
        }
      }
    }
  }

  const tfFiles: { readonly file: string; readonly source: string }[] = [];
  for (const name of tfNames) {
    const tfCheck = resolveContainedPathNoSymlink(
      repoReal,
      repoDir,
      [...parsedPath.segments, name],
      "file",
    );
    if (!tfCheck.ok) {
      if (tfCheck.code === "symlink" || tfCheck.code === "escape") {
        violations.push({
          code: "symlink_not_allowed",
          message: tfCheck.message,
        });
      }
      continue;
    }
    tfFiles.push({
      file: name,
      source: readFileSync(tfCheck.realPath, "utf8"),
    });
  }

  // Check 4b: volatile drift-inducing calls in any module .tf file.
  const checkVolatileCalls = (
    relDirLabel: string,
    filesToCheck: readonly { readonly file: string; readonly source: string }[],
  ) => {
    for (const { file, source } of filesToCheck) {
      const execCode = extractHclExecutableCode(source);
      const seenVolatile = new Set<string>();
      for (const match of execCode.matchAll(VOLATILE_CALL_PATTERN)) {
        seenVolatile.add(match[1]!);
      }
      for (const fn of seenVolatile) {
        violations.push({
          code: "volatile_function_call",
          message: `${relDirLabel}/${file} calls drift-inducing volatile function ${fn}()`,
        });
      }
    }
  };
  checkVolatileCalls(modulePath, tfFiles);

  let parsed: ReturnType<typeof parseTopLevelHcl>;
  try {
    parsed = parseTopLevelHcl(tfFiles);
  } catch (error) {
    violations.push({
      code: "invalid_hcl_syntax",
      message: `failed to parse HCL in "${modulePath}": ${error instanceof Error ? error.message : String(error)}`,
    });
    return emptyAudit(tfFiles.length, hasLockfile, edgeProviderVersion);
  }

  // Check 3: `.well-known/takosumi.json` outputName & originOutput references.
  const manifestCheck = resolveContainedPathNoSymlink(
    repoReal,
    repoDir,
    [".well-known", "takosumi.json"],
    "file",
  );
  const hasTakosumiManifest = manifestCheck.ok;
  if (!manifestCheck.ok) {
    if (manifestCheck.code === "symlink" || manifestCheck.code === "escape") {
      violations.push({
        code: "symlink_not_allowed",
        message: manifestCheck.message,
      });
    }
  } else {
    try {
      const manifest = JSON.parse(
        readFileSync(manifestCheck.realPath, "utf8"),
      ) as {
        install?: { modules?: Record<string, unknown> };
      };
      const modules = manifest?.install?.modules;
      if (
        !modules ||
        typeof modules !== "object" ||
        !Object.hasOwn(modules, modulePath)
      ) {
        violations.push({
          code: "takosumi_manifest_missing_module",
          message: `.well-known/takosumi.json does not declare module "${modulePath}"`,
        });
      } else {
        const refs: { kind: "outputName" | "originOutput"; name: string }[] =
          [];
        collectManifestOutputReferences(modules[modulePath], refs);
        for (const ref of refs) {
          const declared = parsed.outputs.get(ref.name);
          if (!declared) {
            violations.push({
              code: "takosumi_manifest_undeclared_output",
              message: `.well-known/takosumi.json ${ref.kind} "${ref.name}" is not declared by any output block in "${modulePath}"`,
            });
          } else if (declared.sensitive || declared.ephemeral) {
            violations.push({
              code: "takosumi_manifest_restricted_output",
              message: `.well-known/takosumi.json ${ref.kind} "${ref.name}" references a sensitive or ephemeral output`,
            });
          }
        }
      }
    } catch (error) {
      violations.push({
        code: "takosumi_manifest_invalid_json",
        message: `.well-known/takosumi.json is invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  // Check 4a + Form inventory across root module and any local relative child modules.
  const rotatableResources: string[] = [];
  const declaredResourceSet = new Set<string>();
  const declaredFormSet = new Set<string>();
  const unknownEdgeResources = new Set<string>();
  const unconditionalResourceTypes = new Set<string>();
  let hasEmptyHandlers = false;
  let notFoundHandling: string | null = null;
  const visitedModuleDirs = new Set<string>([moduleDir]);

  const inspectParsedScope = (
    scopeParsed: ReturnType<typeof parseTopLevelHcl>,
    scopeLabel: string,
    scopePrefix: string,
    scopeSegments: readonly string[],
    depth: number,
  ) => {
    for (const res of scopeParsed.resources) {
      if (res.type.startsWith("edge_")) {
        declaredResourceSet.add(res.type);
        const mappedForm = EDGE_RESOURCE_TO_FORM[res.type];
        if (mappedForm) {
          declaredFormSet.add(mappedForm);
        } else {
          unknownEdgeResources.add(res.type);
        }
      }

      const assignments = parseHclAssignments(res.body);
      if (!assignments.has("count") && !assignments.has("for_each")) {
        unconditionalResourceTypes.add(res.type);
      }

      if (res.type === "edge_worker_version") {
        const cleanBody = stripHclComments(res.body);
        if (/\bhandlers\s*=\s*\[\s*\]/u.test(cleanBody)) {
          hasEmptyHandlers = true;
        }
        const nfhMatch = /\bnot_found_handling\s*=\s*"([^"]+)"/u.exec(
          cleanBody,
        );
        if (nfhMatch && notFoundHandling === null) {
          notFoundHandling = nfhMatch[1]!;
        }
      }

      if (!ROTATABLE_EDGE_RESOURCE_TYPES.has(res.type)) continue;
      const address = `${scopePrefix}${res.type}.${res.name}`;
      rotatableResources.push(address);
      const lifecycles = extractLifecycleBlocks(res.body);
      const hasCbd = lifecycles.some(
        (lc) => parseHclAssignments(lc).get("create_before_destroy") === "true",
      );
      if (!hasCbd) {
        violations.push({
          code: "missing_create_before_destroy",
          message: `${address} (${scopeLabel}/${res.file}) must declare lifecycle { create_before_destroy = true }`,
        });
      }
      const nameExpr = assignments.get("name");
      if (!nameExpr) {
        violations.push({
          code: "missing_resource_name",
          message: `${address} (${scopeLabel}/${res.file}) is missing a name attribute`,
        });
      } else if (
        !isExpressionContentAddressed(
          nameExpr,
          scopeParsed.locals,
          scopeParsed.variables,
        )
      ) {
        violations.push({
          code: "non_content_addressed_name",
          message: `${address} (${scopeLabel}/${res.file}) name (${nameExpr}) is not content-addressed via a deterministic hash`,
        });
      }
    }

    if (depth >= MAX_CHILD_MODULE_DEPTH) return;
    for (const modCall of scopeParsed.modules) {
      if (
        !modCall.source ||
        (!modCall.source.startsWith("./") && !modCall.source.startsWith("../"))
      ) {
        continue;
      }
      const childSegments = resolveRelativeModuleSegments(
        scopeSegments,
        modCall.source,
      );
      if (!childSegments) {
        violations.push({
          code: "invalid_module_path",
          message: `module "${modCall.name}" in ${scopeLabel}/${modCall.file} has unsafe relative source "${modCall.source}"`,
        });
        continue;
      }
      const childCheck = resolveContainedPathNoSymlink(
        repoReal,
        repoDir,
        childSegments,
        "directory",
      );
      if (!childCheck.ok) {
        violations.push({
          code:
            childCheck.code === "symlink" || childCheck.code === "escape"
              ? "symlink_not_allowed"
              : "module_dir_missing",
          message: `child module "${modCall.name}" (${modCall.source}): ${childCheck.message}`,
        });
        continue;
      }
      if (visitedModuleDirs.has(childCheck.realPath)) continue;
      visitedModuleDirs.add(childCheck.realPath);

      const childLabel = childSegments.join("/") || ".";
      const childTfNames = readdirSync(childCheck.realPath)
        .filter((name) => name.endsWith(".tf"))
        .sort();
      const childTfFiles: { readonly file: string; readonly source: string }[] =
        [];
      for (const name of childTfNames) {
        const tfCheck = resolveContainedPathNoSymlink(
          repoReal,
          repoDir,
          [...childSegments, name],
          "file",
        );
        if (!tfCheck.ok) {
          if (tfCheck.code === "symlink" || tfCheck.code === "escape") {
            violations.push({
              code: "symlink_not_allowed",
              message: tfCheck.message,
            });
          }
          continue;
        }
        childTfFiles.push({
          file: name,
          source: readFileSync(tfCheck.realPath, "utf8"),
        });
      }
      checkVolatileCalls(childLabel, childTfFiles);
      let childParsed: ReturnType<typeof parseTopLevelHcl>;
      try {
        childParsed = parseTopLevelHcl(childTfFiles);
      } catch (error) {
        violations.push({
          code: "invalid_hcl_syntax",
          message: `failed to parse HCL in child module "${childLabel}": ${error instanceof Error ? error.message : String(error)}`,
        });
        continue;
      }
      inspectParsedScope(
        childParsed,
        childLabel,
        `${scopePrefix}module.${modCall.name}.`,
        childSegments,
        depth + 1,
      );
    }
  };

  inspectParsedScope(parsed, modulePath, "", parsedPath.segments, 0);

  for (const unknownRes of [...unknownEdgeResources].sort()) {
    violations.push({
      code: "unknown_edge_resource_type",
      message: `module "${modulePath}" declares unrecognized Edge resource type "${unknownRes}"`,
    });
  }

  const declaredResources = [...declaredResourceSet].sort();
  const declaredForms = [...declaredFormSet].sort();
  if (options.allowedForms) {
    for (const form of declaredForms) {
      if (!options.allowedForms.has(form)) {
        violations.push({
          code: "unsupported_edge_form",
          message: `module "${modulePath}" declares Edge Form "${form}" outside the allowed Form set`,
        });
      }
    }
  }

  const isStaticOnly =
    declaredResourceSet.has("edge_static_asset_bundle") &&
    !declaredResourceSet.has("edge_worker_bundle") &&
    hasEmptyHandlers;

  // Check 5 (extraction): worker_manifest_*, assets_manifest_*, and schema_manifest_* variable defaults.
  const artifactPins: {
    kind: ArtifactManifestKind;
    url: string;
    sha256: string;
  }[] = [];

  const hasWorkerBundle = unconditionalResourceTypes.has("edge_worker_bundle");
  const hasAssetsBundle = unconditionalResourceTypes.has(
    "edge_static_asset_bundle",
  );
  const hasSchemaSet = unconditionalResourceTypes.has(
    "edge_sqlite_migration_set",
  );

  for (const [kind, required, resourceType, urlVar, shaVar] of [
    [
      "worker",
      hasWorkerBundle,
      "edge_worker_bundle",
      "worker_manifest_url",
      "worker_manifest_sha256",
    ],
    [
      "assets",
      hasAssetsBundle,
      "edge_static_asset_bundle",
      "assets_manifest_url",
      "assets_manifest_sha256",
    ],
    [
      "schema",
      hasSchemaSet,
      "edge_sqlite_migration_set",
      "schema_manifest_url",
      "schema_manifest_sha256",
    ],
  ] as const) {
    const urlDefault = parsed.variables.get(urlVar)?.defaultString ?? null;
    const shaDefault = parsed.variables.get(shaVar)?.defaultString ?? null;
    if (required && (!urlDefault || !shaDefault)) {
      violations.push({
        code: `missing_${kind}_manifest_defaults`,
        message: `module "${modulePath}" declares ${resourceType} but is missing default values for ${urlVar} / ${shaVar}`,
      });
      continue;
    }
    if (urlDefault || shaDefault) {
      if (!urlDefault || !shaDefault) {
        violations.push({
          code: `incomplete_${kind}_manifest_defaults`,
          message: `module "${modulePath}" declares only one of ${urlVar} / ${shaVar}`,
        });
      } else {
        artifactPins.push({ kind, url: urlDefault, sha256: shaDefault });
      }
    }
  }

  return {
    tfFileCount: tfFiles.length,
    hasLockfile,
    edgeProviderVersion,
    hasTakosumiManifest,
    isStaticOnly,
    notFoundHandling,
    declaredResources,
    declaredForms,
    rotatableResources,
    artifactPins,
    violations,
  };
}

// ---------------------------------------------------------------------------
// Check 5: Live artifact manifest & referenced file reachability + SHA-256
// ---------------------------------------------------------------------------

function computeRetryDelayMs(
  baseDelayMs: number,
  attempt: number,
  retryAfterHeader?: string | null,
): number {
  if (baseDelayMs <= 0) return 0;
  let delayMs = baseDelayMs * 2 ** attempt;
  if (retryAfterHeader) {
    const seconds = Number(retryAfterHeader.trim());
    if (Number.isFinite(seconds) && seconds > 0) {
      delayMs = Math.max(
        delayMs,
        Math.min(seconds * 1_000, MAX_RETRY_AFTER_MS),
      );
    }
  }
  return Math.min(delayMs, MAX_RETRY_AFTER_MS);
}

async function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function fetchDirectIdentityArtifact(
  fetchImpl: typeof fetch,
  url: string,
  maxBytes: number,
  timeoutMs: number,
  aggregateBudget?: AggregateByteBudget,
  retryOptions: {
    readonly maxRetries: number;
    readonly retryDelayMs: number;
  } = {
    maxRetries: DEFAULT_ARTIFACT_MAX_RETRIES,
    retryDelayMs: DEFAULT_ARTIFACT_RETRY_DELAY_MS,
  },
): Promise<
  | { readonly ok: true; readonly status: number; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly message: string }
> {
  const urlError = validatePublicHttpsArtifactUrl(url);
  if (urlError) return { ok: false, message: urlError };

  for (let attempt = 0; attempt <= retryOptions.maxRetries; attempt += 1) {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: "GET",
        credentials: "omit",
        redirect: "manual",
        headers: { "accept-encoding": "identity" },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (attempt < retryOptions.maxRetries) {
        await sleepMs(computeRetryDelayMs(retryOptions.retryDelayMs, attempt));
        continue;
      }
      return {
        ok: false,
        message: `failed to fetch ${url}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }

    if (
      !response.redirected &&
      RETRYABLE_HTTP_STATUSES.has(response.status) &&
      attempt < retryOptions.maxRetries
    ) {
      const retryAfter = response.headers.get("retry-after");
      await response.body?.cancel().catch(() => {});
      await sleepMs(
        computeRetryDelayMs(retryOptions.retryDelayMs, attempt, retryAfter),
      );
      continue;
    }

    if (response.status !== 200 || response.redirected) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => {});
      return {
        ok: false,
        message: `${url} must return direct HTTP 200 with zero redirects (got HTTP ${response.status}${location ? ` -> ${location}` : ""})`,
      };
    }
    const encoding = response.headers
      .get("content-encoding")
      ?.trim()
      .toLowerCase();
    if (encoding && encoding !== "identity") {
      await response.body?.cancel().catch(() => {});
      return {
        ok: false,
        message: `${url} returned disallowed content-encoding "${encoding}"; Takoserver requires identity`,
      };
    }
    let bounded: Awaited<ReturnType<typeof readBoundedResponseBytes>>;
    try {
      bounded = await readBoundedResponseBytes(
        response,
        maxBytes,
        url,
        aggregateBudget,
      );
    } catch (error) {
      if (attempt < retryOptions.maxRetries) {
        await sleepMs(computeRetryDelayMs(retryOptions.retryDelayMs, attempt));
        continue;
      }
      return {
        ok: false,
        message: `failed while reading ${url}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    if (!bounded.ok) {
      return { ok: false, message: bounded.message };
    }
    return { ok: true, status: response.status, bytes: bounded.bytes };
  }

  return { ok: false, message: `failed to fetch ${url}` };
}

async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(limit, items.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < items.length) {
        const index = cursor;
        cursor += 1;
        results[index] = await fn(items[index]!, index);
      }
    }),
  );
  return results;
}

export async function verifyArtifactManifests(
  pins: readonly {
    readonly kind: ArtifactManifestKind;
    readonly url: string;
    readonly sha256: string;
  }[],
  fetchImpl: typeof fetch = fetch,
  concurrency = DEFAULT_ARTIFACT_CONCURRENCY,
  limits: ArtifactVerificationLimits = {},
  inspection: ArtifactInspectionOptions = {},
): Promise<{
  readonly manifests: readonly VerifiedArtifactManifest[];
  readonly violations: readonly ConformanceViolation[];
}> {
  const timeoutMs = limits.timeoutMs ?? FETCH_TIMEOUT_MS;
  const maxManifestBytes = limits.maxManifestBytes ?? MAX_MANIFEST_BYTES;
  const maxFileBytes = limits.maxFileBytes ?? MAX_ARTIFACT_FILE_BYTES;
  const maxAggregateBytes =
    limits.maxAggregateBytes ?? MAX_AGGREGATE_MANIFEST_BYTES;
  const maxFiles = limits.maxFiles ?? MAX_MANIFEST_FILES;
  const retryOptions = {
    maxRetries: limits.maxRetries ?? DEFAULT_ARTIFACT_MAX_RETRIES,
    retryDelayMs: limits.retryDelayMs ?? DEFAULT_ARTIFACT_RETRY_DELAY_MS,
  };

  const manifests: VerifiedArtifactManifest[] = [];
  const violations: ConformanceViolation[] = [];

  for (const pin of pins) {
    if (!SHA256_HEX_PATTERN.test(pin.sha256)) {
      violations.push({
        code: "invalid_manifest_sha256",
        message: `${pin.kind}_manifest_sha256 "${pin.sha256}" is not a 64-char lowercase hex SHA-256`,
      });
      continue;
    }
    const fetched = await fetchDirectIdentityArtifact(
      fetchImpl,
      pin.url,
      maxManifestBytes,
      timeoutMs,
      undefined,
      retryOptions,
    );
    if (!fetched.ok) {
      violations.push({
        code: "artifact_manifest_unreachable",
        message: fetched.message,
      });
      continue;
    }
    const actualSha = sha256Hex(fetched.bytes);
    if (actualSha !== pin.sha256) {
      violations.push({
        code: "artifact_manifest_sha256_mismatch",
        message: `${pin.url} sha256 ${actualSha} does not match pinned ${pin.sha256}`,
      });
      continue;
    }

    let parsedManifest: {
      entrypoint?: unknown;
      files?: unknown;
    };
    try {
      parsedManifest = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(fetched.bytes),
      ) as { entrypoint?: unknown; files?: unknown };
    } catch (error) {
      violations.push({
        code: "artifact_manifest_invalid_json",
        message: `${pin.url} is not valid UTF-8 JSON: ${error instanceof Error ? error.message : String(error)}`,
      });
      continue;
    }

    if (
      !Array.isArray(parsedManifest.files) ||
      parsedManifest.files.length === 0
    ) {
      violations.push({
        code: "artifact_manifest_empty_files",
        message: `${pin.url} must declare a non-empty files array`,
      });
      continue;
    }

    if (parsedManifest.files.length > maxFiles) {
      violations.push({
        code: "artifact_manifest_too_many_files",
        message: `${pin.url} declares ${parsedManifest.files.length} files, exceeding Takoserver limit of ${maxFiles}`,
      });
      continue;
    }

    const fileEntries = parsedManifest.files as Array<{
      path?: unknown;
      url?: unknown;
      sha256?: unknown;
      mediaType?: unknown;
    }>;

    if (pin.kind === "worker") {
      if (
        typeof parsedManifest.entrypoint !== "string" ||
        validateManifestRelativePath(parsedManifest.entrypoint) !== null ||
        !fileEntries.some((entry) => entry?.path === parsedManifest.entrypoint)
      ) {
        violations.push({
          code: "worker_manifest_missing_entrypoint",
          message: `${pin.url} entrypoint "${String(parsedManifest.entrypoint ?? "")}" does not match any valid file entry`,
        });
      }
    }

    const seenPaths = new Set<string>();
    const duplicateIndices = new Set<number>();
    for (let idx = 0; idx < fileEntries.length; idx += 1) {
      const p = fileEntries[idx]?.path;
      if (typeof p === "string" && p.length > 0) {
        if (seenPaths.has(p)) {
          duplicateIndices.add(idx);
        } else {
          seenPaths.add(p);
        }
      }
    }

    const aggregateBudget: AggregateByteBudget = {
      used: 0,
      limit: maxAggregateBytes,
    };

    let capturedWorkerEntrypointText: string | null = null;
    let capturedIndexHtmlText: string | null = null;
    const workerEntrypointPath =
      pin.kind === "worker" && typeof parsedManifest.entrypoint === "string"
        ? parsedManifest.entrypoint
        : null;

    const checkedFiles = await mapBounded(
      fileEntries,
      concurrency,
      async (
        entry,
        index,
      ): Promise<
        | { readonly ok: true; readonly file: VerifiedArtifactFile }
        | { readonly ok: false; readonly violation: ConformanceViolation }
      > => {
        const path = typeof entry?.path === "string" ? entry.path : "";
        const url = typeof entry?.url === "string" ? entry.url : "";
        const expectedSha =
          typeof entry?.sha256 === "string" ? entry.sha256 : "";
        const pathErr = validateManifestRelativePath(path);
        if (pathErr) {
          return {
            ok: false,
            violation: {
              code: "artifact_file_invalid_path",
              message: `${pin.url} references ${pathErr}`,
            },
          };
        }
        if (duplicateIndices.has(index)) {
          return {
            ok: false,
            violation: {
              code: "artifact_file_duplicate_path",
              message: `${pin.url} declares duplicate file path "${path}"`,
            },
          };
        }
        if (!SHA256_HEX_PATTERN.test(expectedSha)) {
          return {
            ok: false,
            violation: {
              code: "artifact_file_invalid_sha256",
              message: `${pin.url} file "${path}" has invalid sha256 "${expectedSha}"`,
            },
          };
        }
        let mediaType: string | undefined;
        if (pin.kind === "assets" || entry?.mediaType !== undefined) {
          const mediaTypeErr = validateManifestMediaType(entry?.mediaType);
          if (mediaTypeErr) {
            return {
              ok: false,
              violation: {
                code: "artifact_file_invalid_media_type",
                message: `${pin.url} file "${path}" has ${mediaTypeErr}`,
              },
            };
          }
          mediaType = entry.mediaType as string;
        }
        const fileRes = await fetchDirectIdentityArtifact(
          fetchImpl,
          url,
          maxFileBytes,
          timeoutMs,
          aggregateBudget,
          retryOptions,
        );
        if (!fileRes.ok) {
          return {
            ok: false,
            violation: {
              code: "artifact_file_unreachable",
              message: `${pin.url} referenced file "${path}": ${fileRes.message}`,
            },
          };
        }
        const fileSha = sha256Hex(fileRes.bytes);
        if (fileSha !== expectedSha) {
          return {
            ok: false,
            violation: {
              code: "artifact_file_sha256_mismatch",
              message: `${url} (${path}) sha256 ${fileSha} does not match manifest ${expectedSha}`,
            },
          };
        }
        if (
          inspection.checkWorkerAssetsGuard &&
          pin.kind === "worker" &&
          workerEntrypointPath !== null &&
          path === workerEntrypointPath
        ) {
          capturedWorkerEntrypointText = new TextDecoder("utf-8").decode(
            fileRes.bytes,
          );
        }
        if (
          inspection.checkStaticHtmlRoutes &&
          inspection.isStaticOnly &&
          inspection.notFoundHandling === "single_page_application" &&
          pin.kind === "assets" &&
          path === "index.html"
        ) {
          capturedIndexHtmlText = new TextDecoder("utf-8").decode(
            fileRes.bytes,
          );
        }
        return {
          ok: true,
          file: {
            path,
            url,
            sha256: fileSha,
            ...(mediaType ? { mediaType } : {}),
            bytes: fileRes.bytes.byteLength,
            status: fileRes.status,
          },
        };
      },
    );

    const verifiedFiles: VerifiedArtifactFile[] = [];
    for (const outcome of checkedFiles) {
      if (outcome.ok) verifiedFiles.push(outcome.file);
      else violations.push(outcome.violation);
    }

    if (
      inspection.checkWorkerAssetsGuard &&
      pin.kind === "worker" &&
      capturedWorkerEntrypointText !== null
    ) {
      const unguarded = detectUnguardedAssetsFetch(
        capturedWorkerEntrypointText,
      );
      if (unguarded.length > 0) {
        violations.push({
          code: "unguarded_assets_binding_call",
          message: `${pin.url} entrypoint calls ASSETS.fetch() without guarding missing env.ASSETS (${unguarded.length} occurrence(s))`,
        });
      }
    }

    if (
      inspection.checkStaticHtmlRoutes &&
      inspection.isStaticOnly &&
      inspection.notFoundHandling === "single_page_application" &&
      pin.kind === "assets" &&
      capturedIndexHtmlText !== null
    ) {
      const { brokenCleanRoutes } = detectMissingExtensionlessHtmlRoutes(
        verifiedFiles.map((file) => file.path),
        capturedIndexHtmlText,
      );
      if (brokenCleanRoutes.length > 0) {
        violations.push({
          code: "missing_extensionless_html_route",
          message: `${pin.url} is missing extensionless HTML route aliases linked from index.html: ${brokenCleanRoutes.join(", ")}`,
        });
      }
    }

    manifests.push({
      kind: pin.kind,
      url: pin.url,
      sha256: actualSha,
      bytes: fetched.bytes.byteLength,
      status: fetched.status,
      files: verifiedFiles,
    });
  }

  return { manifests, violations };
}

// ---------------------------------------------------------------------------
// Top-level orchestrator
// ---------------------------------------------------------------------------

export async function checkListingConformance(
  target: CatalogListingTarget,
  deps: ConformanceDependencies = {},
): Promise<ListingConformanceReport> {
  const resolveGitRefs = deps.resolveGitRefs ?? defaultResolveGitRefs;
  const checkoutSource = deps.checkoutSource ?? defaultCheckoutSource;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const violations: ConformanceViolation[] = [];

  const parsedPath = parseSafeModulePath(target.path);
  const modulePath = parsedPath.ok ? parsedPath.path : target.path;

  const failEarly = (
    resolvedRef: string | null = null,
    resolvedCommit: string | null = null,
  ): ListingConformanceReport => ({
    id: target.id,
    git: target.git,
    modulePath,
    resolvedRef,
    resolvedCommit,
    ok: false,
    tfFileCount: 0,
    hasLockfile: false,
    edgeProviderVersion: null,
    hasTakosumiManifest: false,
    isStaticOnly: false,
    notFoundHandling: null,
    declaredResources: [],
    declaredForms: [],
    rotatableResources: [],
    manifests: [],
    violations,
  });

  const gitUrlError = validatePublicHttpsGitUrl(target.git);
  if (gitUrlError) {
    violations.push({ code: "invalid_git_url", message: gitUrlError });
  }
  if (target.ref !== undefined && target.ref.trim() !== "") {
    const refError = validateGitRef(target.ref.trim());
    if (refError) {
      violations.push({ code: "invalid_git_ref", message: refError });
    }
  }
  if (!parsedPath.ok) {
    violations.push({
      code: "invalid_module_path",
      message: parsedPath.message,
    });
  }
  if (violations.length > 0) {
    return failEarly();
  }

  let resolvedRef: string | null = null;
  let resolvedCommit: string | null = null;
  try {
    const refs = await resolveGitRefs(target.git);
    const selected = selectTargetGitRef(refs, target.ref);
    if (!selected) {
      violations.push({
        code: "git_ref_unreachable",
        message: target.ref
          ? `ref "${target.ref}" was not found on ${target.git}`
          : `no reachable SemVer tag or HEAD ref found on ${target.git}`,
      });
      return failEarly();
    }
    resolvedRef = selected.ref;
    resolvedCommit = selected.commit;
  } catch (error) {
    violations.push({
      code: "git_repo_unreachable",
      message: error instanceof Error ? error.message : String(error),
    });
    return failEarly();
  }

  let checkout: { readonly repoDir: string; readonly cleanup: () => void };
  try {
    checkout = await checkoutSource(target.git, resolvedRef, resolvedCommit);
  } catch (error) {
    violations.push({
      code: "git_checkout_failed",
      message: error instanceof Error ? error.message : String(error),
    });
    return failEarly(resolvedRef, resolvedCommit);
  }

  try {
    const audit = auditModuleDirectory(checkout.repoDir, modulePath, {
      ...(deps.expectedEdgeProviderVersion !== undefined
        ? { expectedEdgeProviderVersion: deps.expectedEdgeProviderVersion }
        : {}),
      ...(deps.allowedForms !== undefined
        ? { allowedForms: deps.allowedForms }
        : {}),
    });
    violations.push(...audit.violations);
    const artifactCheck = await verifyArtifactManifests(
      audit.artifactPins,
      fetchImpl,
      deps.artifactConcurrency ?? DEFAULT_ARTIFACT_CONCURRENCY,
      deps.artifactLimits,
      {
        checkWorkerAssetsGuard: deps.checkWorkerAssetsGuard ?? false,
        checkStaticHtmlRoutes: deps.checkStaticHtmlRoutes ?? false,
        isStaticOnly: audit.isStaticOnly,
        notFoundHandling: audit.notFoundHandling,
      },
    );
    violations.push(...artifactCheck.violations);
    return {
      id: target.id,
      git: target.git,
      modulePath,
      resolvedRef,
      resolvedCommit,
      ok: violations.length === 0,
      tfFileCount: audit.tfFileCount,
      hasLockfile: audit.hasLockfile,
      edgeProviderVersion: audit.edgeProviderVersion,
      hasTakosumiManifest: audit.hasTakosumiManifest,
      isStaticOnly: audit.isStaticOnly,
      notFoundHandling: audit.notFoundHandling,
      declaredResources: audit.declaredResources,
      declaredForms: audit.declaredForms,
      rotatableResources: audit.rotatableResources,
      manifests: artifactCheck.manifests,
      violations,
    };
  } finally {
    checkout.cleanup();
  }
}

export async function checkCatalogConformance(
  targets: readonly CatalogListingTarget[],
  deps: ConformanceDependencies = {},
): Promise<CatalogConformanceSummary> {
  const selected = deps.includeInDevelopment
    ? targets.filter((item) => item.availability !== "hidden")
    : targets.filter((item) => (item.availability ?? "visible") === "visible");
  const skippedCount = targets.length - selected.length;
  const rawConcurrency = deps.listingConcurrency ?? DEFAULT_LISTING_CONCURRENCY;
  const listingConcurrency = Number.isSafeInteger(rawConcurrency)
    ? Math.max(1, rawConcurrency)
    : DEFAULT_LISTING_CONCURRENCY;
  const effectiveDeps: ConformanceDependencies =
    deps.artifactConcurrency !== undefined || listingConcurrency <= 1
      ? deps
      : {
          ...deps,
          artifactConcurrency: Math.min(
            DEFAULT_ARTIFACT_CONCURRENCY,
            Math.max(4, Math.floor(24 / listingConcurrency)),
          ),
        };
  const listings = await mapBounded(selected, listingConcurrency, (target) =>
    checkListingConformance(target, effectiveDeps),
  );
  return {
    ok: selected.length > 0 && listings.every((report) => report.ok),
    checkedCount: listings.length,
    skippedCount,
    listings,
  };
}

export async function fetchVisibleListingsFromStore(
  storeUrl: string,
  fetchImpl: typeof fetch = fetch,
  options: { readonly maxPageBytes?: number; readonly timeoutMs?: number } = {},
): Promise<CatalogListingTarget[]> {
  const urlError = validatePublicHttpsStoreUrl(storeUrl);
  if (urlError) {
    throw new Error(urlError);
  }
  const base = storeUrl.trim().replace(/\/+$/u, "");
  const maxPageBytes = options.maxPageBytes ?? MAX_STORE_PAGE_BYTES;
  const timeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS;
  const out: CatalogListingTarget[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    pages += 1;
    if (pages > 50) throw new Error("catalog pagination exceeded 50 pages");
    const params = new URLSearchParams({ limit: "100" });
    if (cursor) params.set("cursor", cursor);
    const pageUrl = `${base}/tcs/v2/listings?${params}`;
    const res = await fetchImpl(pageUrl, {
      method: "GET",
      credentials: "omit",
      redirect: "manual",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status !== 200 || res.redirected) {
      await res.body?.cancel().catch(() => {});
      throw new Error(
        `GET ${pageUrl} must return direct HTTP 200 without redirects (got HTTP ${res.status})`,
      );
    }
    const bounded = await readBoundedResponseBytes(res, maxPageBytes, pageUrl);
    if (!bounded.ok) {
      throw new Error(bounded.message);
    }
    const page = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bounded.bytes),
    ) as ListingsPageV2;
    if (!Array.isArray(page?.items)) {
      throw new Error(`GET ${pageUrl} returned invalid listings payload`);
    }
    for (const item of page.items) {
      if (item.badges?.includes("in_development")) continue;
      out.push({
        id: item.id,
        git: item.source.git,
        path: item.source.path ?? ".",
        availability: "visible",
      });
    }
    cursor = page.nextCursor;
  } while (cursor);
  return out;
}
