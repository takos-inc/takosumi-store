/**
 * Pre-publish conformance and reachability verification for visible
 * `takosumi-store` catalog listings.
 *
 * Enforces five checks before a catalog listing is promoted or kept visible:
 * 1. Git repository & target ref/tag reachability (explicit ref or highest
 *    SemVer tag, falling back to HEAD).
 * 2. Presence of `.tf` root module files and `.terraform.lock.hcl` at the
 *    listing's `modulePath`.
 * 3. `.well-known/takosumi.json` (when present) `outputName` and `originOutput`
 *    references match declared non-sensitive, non-ephemeral `output` blocks.
 * 4. Rotatable Edge 1.0.0 resources (`edge_worker_bundle`,
 *    `edge_worker_version`, `edge_sqlite_migration_set`,
 *    `edge_sqlite_migration_application`) declare `create_before_destroy = true`
 *    and content-addressed names, and no module file calls volatile
 *    drift-inducing functions (`timestamp()`, `uuid()`, `plantimestamp()`).
 * 5. Declared `worker_manifest_url` / `schema_manifest_url` defaults and every
 *    file referenced inside those manifests are reachable over direct HTTP 200
 *    (`redirect: "manual"`, `accept-encoding: identity`, zero redirects) with
 *    exact SHA-256 digest agreement.
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const ROTATABLE_EDGE_RESOURCE_TYPES = new Set([
  "edge_worker_bundle",
  "edge_worker_version",
  "edge_sqlite_migration_set",
  "edge_sqlite_migration_application",
]);

const VOLATILE_CALL_PATTERN = /\b(timestamp|uuid|plantimestamp)\s*\(/gu;
const CONTENT_HASH_CALL_PATTERN =
  /\b(?:sha256|sha512|sha1|md5|filesha256|filesha512|filemd5)\s*\(/u;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/u;
const SEMVER_TAG_PATTERN =
  /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?$/u;
const COMMIT_HEX_PATTERN = /^[0-9a-f]{40}$/u;
const MAX_ARTIFACT_URL_BYTES = 8192;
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

export interface VerifiedArtifactFile {
  readonly path: string;
  readonly url: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly status: number;
}

export interface VerifiedArtifactManifest {
  readonly kind: "worker" | "schema";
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
  readonly hasTakosumiManifest: boolean;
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
  readonly artifactConcurrency?: number;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function normalizeModulePath(path: string): string {
  const trimmed = path
    .trim()
    .replace(/^(?:\.\/|\/)+/u, "")
    .replace(/\/+$/u, "");
  return trimmed === "" || trimmed === "." ? "." : trimmed;
}

// ---------------------------------------------------------------------------
// Check 1: SemVer tag parsing and Git ref resolution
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
  const result = spawnSync(
    "git",
    [
      "ls-remote",
      "--heads",
      "--tags",
      gitUrl,
      "HEAD",
      "refs/heads/*",
      "refs/tags/*",
    ],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30_000,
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
  const repoDir = mkdtempSync(join(tmpdir(), "takosumi-conformance-"));
  chmodSync(repoDir, 0o700);
  const cleanup = () => {
    rmSync(repoDir, { recursive: true, force: true });
  };
  try {
    const runGit = (args: string[]) => {
      const res = spawnSync("git", args, {
        cwd: repoDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 60_000,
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
    runGit(["remote", "add", "origin", gitUrl]);
    // Fetch by exact commit when server supports uploadpack.allowReachableSHA1InWant,
    // otherwise fetch the resolved tag/ref and verify HEAD matches resolvedCommit.
    try {
      runGit(["fetch", "--quiet", "--depth=1", "origin", resolvedCommit]);
    } catch {
      runGit(["fetch", "--quiet", "--depth=1", "origin", resolvedRef]);
    }
    runGit(["checkout", "--quiet", "FETCH_HEAD"]);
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
// Checks 2, 3, 4: HCL parsing & OpenTofu / Takosumi manifest conformance
// ---------------------------------------------------------------------------

/**
 * Strips `#` / `//` line comments and `/* ... *\/` block comments while
 * preserving quoted strings intact (so `https://...` inside strings is never
 * truncated).
 */
export function stripHclComments(source: string): string {
  let out = "";
  let i = 0;
  let inString = false;
  let escaped = false;
  let templateDepth = 0;

  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];

    if (inString && templateDepth === 0) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === "$" && next === "{") {
        out += "{";
        templateDepth = 1;
        i += 2;
        continue;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (templateDepth > 0) {
      if (ch === "{") {
        templateDepth += 1;
        out += ch;
        i += 1;
        continue;
      }
      if (ch === "}") {
        templateDepth -= 1;
        out += ch;
        i += 1;
        continue;
      }
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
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
        if (source[i] === "\n") out += "\n";
        i += 1;
      }
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Extracts only executable HCL expression text (stripping comments and literal
 * string contents outside `${ ... }` interpolations) so volatile call scanning
 * catches `"${timestamp()}"` without false-positives on descriptions or
 * comments.
 */
export function extractHclExecutableCode(source: string): string {
  const noComments = stripHclComments(source);
  let out = "";
  let i = 0;
  while (i < noComments.length) {
    const ch = noComments[i]!;
    if (ch === '"') {
      // Walk string literal, emitting only `${ ... }` template expressions.
      i += 1;
      let escaped = false;
      out += " ";
      while (i < noComments.length) {
        const sc = noComments[i]!;
        if (escaped) {
          escaped = false;
          i += 1;
          continue;
        }
        if (sc === "\\") {
          escaped = true;
          i += 1;
          continue;
        }
        if (sc === "$" && noComments[i + 1] === "{") {
          i += 2;
          let depth = 1;
          let nestedStr = false;
          let nestedEsc = false;
          while (i < noComments.length && depth > 0) {
            const tc = noComments[i]!;
            if (nestedStr) {
              if (nestedEsc) nestedEsc = false;
              else if (tc === "\\") nestedEsc = true;
              else if (tc === '"') nestedStr = false;
              i += 1;
              continue;
            }
            if (tc === '"') {
              nestedStr = true;
              out += " ";
              i += 1;
              continue;
            }
            if (tc === "{") depth += 1;
            else if (tc === "}") {
              depth -= 1;
              if (depth === 0) {
                i += 1;
                break;
              }
            }
            out += tc;
            i += 1;
          }
          out += " ";
          continue;
        }
        if (sc === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function readBalancedBlock(
  source: string,
  openBraceIndex: number,
): { readonly body: string; readonly endIndex: number } {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = openBraceIndex; i < source.length; i += 1) {
    const ch = source[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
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
  }
  throw new Error("unbalanced HCL block");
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

function parseTopLevelHcl(
  files: readonly { readonly file: string; readonly source: string }[],
): {
  readonly resources: ParsedResource[];
  readonly outputs: Map<string, ParsedOutput>;
  readonly variables: Map<string, ParsedVariable>;
  readonly locals: Map<string, string>;
} {
  const resources: ParsedResource[] = [];
  const outputs = new Map<string, ParsedOutput>();
  const variables = new Map<string, ParsedVariable>();
  const locals = new Map<string, string>();

  for (const { file, source } of files) {
    const clean = stripHclComments(source);
    let i = 0;
    while (i < clean.length) {
      // Skip whitespace
      while (i < clean.length && /\s/u.test(clean[i]!)) i += 1;
      if (i >= clean.length) break;

      const rest = clean.slice(i);
      const resourceMatch = /^resource\s+"([^"]+)"\s+"([^"]+)"\s*\{/u.exec(
        rest,
      );
      if (resourceMatch) {
        const openIdx = i + resourceMatch[0].length - 1;
        const { body, endIndex } = readBalancedBlock(clean, openIdx);
        resources.push({
          type: resourceMatch[1]!,
          name: resourceMatch[2]!,
          body,
          file,
        });
        i = endIndex + 1;
        continue;
      }

      const outputMatch = /^output\s+"([^"]+)"\s*\{/u.exec(rest);
      if (outputMatch) {
        const openIdx = i + outputMatch[0].length - 1;
        const { body, endIndex } = readBalancedBlock(clean, openIdx);
        outputs.set(outputMatch[1]!, {
          name: outputMatch[1]!,
          sensitive: /(?:^|\n)\s*sensitive\s*=\s*true\b/u.test(body),
          ephemeral: /(?:^|\n)\s*ephemeral\s*=\s*true\b/u.test(body),
        });
        i = endIndex + 1;
        continue;
      }

      const variableMatch = /^variable\s+"([^"]+)"\s*\{/u.exec(rest);
      if (variableMatch) {
        const openIdx = i + variableMatch[0].length - 1;
        const { body, endIndex } = readBalancedBlock(clean, openIdx);
        const defaultMatch = /(?:^|\n)\s*default\s*=\s*"([^"]*)"/u.exec(body);
        variables.set(variableMatch[1]!, {
          name: variableMatch[1]!,
          defaultString: defaultMatch ? defaultMatch[1]! : null,
        });
        i = endIndex + 1;
        continue;
      }

      const localsMatch = /^locals\s*\{/u.exec(rest);
      if (localsMatch) {
        const openIdx = i + localsMatch[0].length - 1;
        const { body, endIndex } = readBalancedBlock(clean, openIdx);
        for (const [k, expr] of parseHclAssignments(body)) {
          locals.set(k, expr);
        }
        i = endIndex + 1;
        continue;
      }

      // Advance past any other top-level block cleanly.
      const genericBlock =
        /^[A-Za-z_][A-Za-z0-9_-]*(?:\s+"[^"]*"|\s+[A-Za-z_][A-Za-z0-9_-]*)*\s*\{/u.exec(
          rest,
        );
      if (genericBlock) {
        const openIdx = i + genericBlock[0].length - 1;
        const { endIndex } = readBalancedBlock(clean, openIdx);
        i = endIndex + 1;
        continue;
      }
      // Fallback: advance to next line.
      const nl = clean.indexOf("\n", i);
      if (nl === -1) break;
      i = nl + 1;
    }
  }
  return { resources, outputs, variables, locals };
}

/**
 * Parses top-level `key = <expr>` assignments inside an HCL block (handling
 * nested `{}`, `()`, `[]`, and strings across multiple lines).
 */
function parseHclAssignments(blockBody: string): Map<string, string> {
  const assignments = new Map<string, string>();
  let i = 0;
  while (i < blockBody.length) {
    while (i < blockBody.length && /\s/u.test(blockBody[i]!)) i += 1;
    if (i >= blockBody.length) break;

    const rest = blockBody.slice(i);
    // Skip nested blocks like `lifecycle { ... }` or `spec { ... }`.
    const nestedBlock = /^[A-Za-z_][A-Za-z0-9_-]*(?:\s+"[^"]*")*\s*\{/u.exec(
      rest,
    );
    if (nestedBlock) {
      const openIdx = i + nestedBlock[0].length - 1;
      const { endIndex } = readBalancedBlock(blockBody, openIdx);
      i = endIndex + 1;
      continue;
    }

    const assignMatch = /^([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*/u.exec(rest);
    if (!assignMatch) {
      const nl = blockBody.indexOf("\n", i);
      if (nl === -1) break;
      i = nl + 1;
      continue;
    }
    const key = assignMatch[1]!;
    const exprStart = i + assignMatch[0].length;
    let j = exprStart;
    let brace = 0;
    let paren = 0;
    let bracket = 0;
    let inString = false;
    let escaped = false;
    while (j < blockBody.length) {
      const ch = blockBody[j]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        j += 1;
        continue;
      }
      if (ch === '"') {
        inString = true;
        j += 1;
        continue;
      }
      if (ch === "{") brace += 1;
      else if (ch === "}") brace -= 1;
      else if (ch === "(") paren += 1;
      else if (ch === ")") paren -= 1;
      else if (ch === "[") bracket += 1;
      else if (ch === "]") bracket -= 1;
      else if (ch === "\n" && brace === 0 && paren === 0 && bracket === 0) {
        break;
      }
      j += 1;
    }
    assignments.set(key, blockBody.slice(exprStart, j).trim());
    i = j + 1;
  }
  return assignments;
}

function extractLifecycleBlocks(resourceBody: string): string[] {
  const blocks: string[] = [];
  const regex = /(?:^|\n)\s*lifecycle\s*\{/gu;
  for (const match of resourceBody.matchAll(regex)) {
    const openIdx = match.index! + match[0].length - 1;
    blocks.push(readBalancedBlock(resourceBody, openIdx).body);
  }
  return blocks;
}

function isExpressionContentAddressed(
  expr: string,
  locals: ReadonlyMap<string, string>,
  visited = new Set<string>(),
): boolean {
  if (CONTENT_HASH_CALL_PATTERN.test(expr)) return true;
  for (const match of expr.matchAll(/\blocal\.([A-Za-z_][A-Za-z0-9_-]*)\b/gu)) {
    const refName = match[1]!;
    if (visited.has(refName)) continue;
    visited.add(refName);
    const targetExpr = locals.get(refName);
    if (
      targetExpr &&
      isExpressionContentAddressed(targetExpr, locals, visited)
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

export interface ModuleAuditResult {
  readonly tfFileCount: number;
  readonly hasLockfile: boolean;
  readonly hasTakosumiManifest: boolean;
  readonly rotatableResources: readonly string[];
  readonly artifactPins: readonly {
    readonly kind: "worker" | "schema";
    readonly url: string;
    readonly sha256: string;
  }[];
  readonly violations: readonly ConformanceViolation[];
}

export function auditModuleDirectory(
  repoDir: string,
  rawModulePath: string,
): ModuleAuditResult {
  const violations: ConformanceViolation[] = [];
  const modulePath = normalizeModulePath(rawModulePath);
  const moduleDir =
    modulePath === "." ? resolve(repoDir) : resolve(repoDir, modulePath);

  if (!existsSync(moduleDir) || !statSync(moduleDir).isDirectory()) {
    violations.push({
      code: "module_dir_missing",
      message: `module directory "${modulePath}" does not exist in checked-out repository`,
    });
    return {
      tfFileCount: 0,
      hasLockfile: false,
      hasTakosumiManifest: false,
      rotatableResources: [],
      artifactPins: [],
      violations,
    };
  }

  const entries = readdirSync(moduleDir);
  const tfNames = entries.filter((name) => name.endsWith(".tf")).sort();
  if (tfNames.length === 0) {
    violations.push({
      code: "missing_tf_files",
      message: `module "${modulePath}" contains no .tf files`,
    });
  }

  const lockfilePath = join(moduleDir, ".terraform.lock.hcl");
  const hasLockfile =
    existsSync(lockfilePath) &&
    statSync(lockfilePath).isFile() &&
    readFileSync(lockfilePath, "utf8").trim().length > 0;
  if (!hasLockfile) {
    violations.push({
      code: "missing_terraform_lockfile",
      message: `module "${modulePath}" is missing a non-empty .terraform.lock.hcl`,
    });
  }

  const tfFiles = tfNames.map((name) => ({
    file: name,
    source: readFileSync(join(moduleDir, name), "utf8"),
  }));

  // Check 4b: volatile drift-inducing calls in any module .tf file.
  for (const { file, source } of tfFiles) {
    const execCode = extractHclExecutableCode(source);
    const seenVolatile = new Set<string>();
    for (const match of execCode.matchAll(VOLATILE_CALL_PATTERN)) {
      seenVolatile.add(match[1]!);
    }
    for (const fn of seenVolatile) {
      violations.push({
        code: "volatile_function_call",
        message: `${modulePath}/${file} calls drift-inducing volatile function ${fn}()`,
      });
    }
  }

  const parsed = parseTopLevelHcl(tfFiles);

  // Check 3: `.well-known/takosumi.json` outputName & originOutput references.
  const manifestPath = resolve(repoDir, ".well-known/takosumi.json");
  const hasTakosumiManifest =
    existsSync(manifestPath) && statSync(manifestPath).isFile();
  if (hasTakosumiManifest) {
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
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

  // Check 4a: rotatable Edge 1.0.0 resources require create_before_destroy = true
  // and content-addressed names.
  const rotatableResources: string[] = [];
  for (const res of parsed.resources) {
    if (!ROTATABLE_EDGE_RESOURCE_TYPES.has(res.type)) continue;
    const address = `${res.type}.${res.name}`;
    rotatableResources.push(address);
    const lifecycles = extractLifecycleBlocks(res.body);
    const hasCbd = lifecycles.some((lc) =>
      /(?:^|\n)\s*create_before_destroy\s*=\s*true\b/u.test(lc),
    );
    if (!hasCbd) {
      violations.push({
        code: "missing_create_before_destroy",
        message: `${address} (${modulePath}/${res.file}) must declare lifecycle { create_before_destroy = true }`,
      });
    }
    const assignments = parseHclAssignments(res.body);
    const nameExpr = assignments.get("name");
    if (!nameExpr) {
      violations.push({
        code: "missing_resource_name",
        message: `${address} (${modulePath}/${res.file}) is missing a name attribute`,
      });
    } else if (!isExpressionContentAddressed(nameExpr, parsed.locals)) {
      violations.push({
        code: "non_content_addressed_name",
        message: `${address} (${modulePath}/${res.file}) name (${nameExpr}) is not content-addressed via a deterministic hash`,
      });
    }
  }

  // Check 5 (extraction): worker_manifest_* and schema_manifest_* variable defaults.
  const artifactPins: {
    kind: "worker" | "schema";
    url: string;
    sha256: string;
  }[] = [];

  const hasWorkerBundle = parsed.resources.some(
    (r) => r.type === "edge_worker_bundle",
  );
  const hasSchemaSet = parsed.resources.some(
    (r) => r.type === "edge_sqlite_migration_set",
  );

  for (const [kind, required, urlVar, shaVar] of [
    [
      "worker",
      hasWorkerBundle,
      "worker_manifest_url",
      "worker_manifest_sha256",
    ],
    ["schema", hasSchemaSet, "schema_manifest_url", "schema_manifest_sha256"],
  ] as const) {
    const urlDefault = parsed.variables.get(urlVar)?.defaultString ?? null;
    const shaDefault = parsed.variables.get(shaVar)?.defaultString ?? null;
    if (required && (!urlDefault || !shaDefault)) {
      violations.push({
        code: `missing_${kind}_manifest_defaults`,
        message: `module "${modulePath}" declares ${kind === "worker" ? "edge_worker_bundle" : "edge_sqlite_migration_set"} but is missing default values for ${urlVar} / ${shaVar}`,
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
    hasTakosumiManifest,
    rotatableResources,
    artifactPins,
    violations,
  };
}

// ---------------------------------------------------------------------------
// Check 5: Live artifact manifest & referenced file reachability + SHA-256
// ---------------------------------------------------------------------------

export function validatePublicHttpsArtifactUrl(value: string): string | null {
  if (Buffer.byteLength(value, "utf8") > MAX_ARTIFACT_URL_BYTES) {
    return `artifact URL exceeds ${MAX_ARTIFACT_URL_BYTES} bytes`;
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return `invalid artifact URL: ${value}`;
  }
  if (parsed.href !== value) {
    return `artifact URL must be canonical: ${value}`;
  }
  if (parsed.protocol !== "https:") {
    return `artifact URL must use https://: ${value}`;
  }
  if (parsed.port !== "") {
    return `artifact URL must not specify an explicit port: ${value}`;
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return `artifact URL must not carry credentials: ${value}`;
  }
  if (
    parsed.search !== "" ||
    parsed.hash !== "" ||
    value.includes("?") ||
    value.includes("#")
  ) {
    return `artifact URL must not include query or fragment: ${value}`;
  }
  const hostname = parsed.hostname.toLowerCase();
  if (
    !hostname ||
    hostname === "localhost" ||
    !hostname.includes(".") ||
    hostname.startsWith("[") ||
    isIP(hostname) !== 0 ||
    RESERVED_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix))
  ) {
    return `artifact URL hostname must be a public DNS name: ${value}`;
  }
  return null;
}

async function fetchDirectIdentityArtifact(
  fetchImpl: typeof fetch,
  url: string,
): Promise<
  | { readonly ok: true; readonly status: number; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly message: string }
> {
  const urlError = validatePublicHttpsArtifactUrl(url);
  if (urlError) return { ok: false, message: urlError };
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      credentials: "omit",
      redirect: "manual",
      headers: { "accept-encoding": "identity" },
    });
  } catch (error) {
    return {
      ok: false,
      message: `failed to fetch ${url}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (response.status !== 200 || response.redirected) {
    const location = response.headers.get("location");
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
    return {
      ok: false,
      message: `${url} returned disallowed content-encoding "${encoding}"; Takoserver requires identity`,
    };
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  return { ok: true, status: response.status, bytes };
}

async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(limit, items.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < items.length) {
        const index = cursor;
        cursor += 1;
        results[index] = await fn(items[index]!);
      }
    }),
  );
  return results;
}

export async function verifyArtifactManifests(
  pins: readonly {
    readonly kind: "worker" | "schema";
    readonly url: string;
    readonly sha256: string;
  }[],
  fetchImpl: typeof fetch = fetch,
  concurrency = 6,
): Promise<{
  readonly manifests: readonly VerifiedArtifactManifest[];
  readonly violations: readonly ConformanceViolation[];
}> {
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
    const fetched = await fetchDirectIdentityArtifact(fetchImpl, pin.url);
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

    const fileEntries = parsedManifest.files as Array<{
      path?: unknown;
      url?: unknown;
      sha256?: unknown;
    }>;

    if (pin.kind === "worker") {
      if (
        typeof parsedManifest.entrypoint !== "string" ||
        !fileEntries.some((entry) => entry?.path === parsedManifest.entrypoint)
      ) {
        violations.push({
          code: "worker_manifest_missing_entrypoint",
          message: `${pin.url} entrypoint "${String(parsedManifest.entrypoint ?? "")}" does not match any file entry`,
        });
      }
    }

    const checkedFiles = await mapBounded(
      fileEntries,
      concurrency,
      async (
        entry,
      ): Promise<
        | { readonly ok: true; readonly file: VerifiedArtifactFile }
        | { readonly ok: false; readonly violation: ConformanceViolation }
      > => {
        const path = typeof entry?.path === "string" ? entry.path : "";
        const url = typeof entry?.url === "string" ? entry.url : "";
        const expectedSha =
          typeof entry?.sha256 === "string" ? entry.sha256 : "";
        if (!path || path.startsWith("/") || path.includes("..")) {
          return {
            ok: false,
            violation: {
              code: "artifact_file_invalid_path",
              message: `${pin.url} references invalid file path "${path}"`,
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
        const fileRes = await fetchDirectIdentityArtifact(fetchImpl, url);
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
        return {
          ok: true,
          file: {
            path,
            url,
            sha256: fileSha,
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
  const modulePath = normalizeModulePath(target.path);
  const violations: ConformanceViolation[] = [];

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
      return {
        id: target.id,
        git: target.git,
        modulePath,
        resolvedRef: null,
        resolvedCommit: null,
        ok: false,
        tfFileCount: 0,
        hasLockfile: false,
        hasTakosumiManifest: false,
        rotatableResources: [],
        manifests: [],
        violations,
      };
    }
    resolvedRef = selected.ref;
    resolvedCommit = selected.commit;
  } catch (error) {
    violations.push({
      code: "git_repo_unreachable",
      message: error instanceof Error ? error.message : String(error),
    });
    return {
      id: target.id,
      git: target.git,
      modulePath,
      resolvedRef: null,
      resolvedCommit: null,
      ok: false,
      tfFileCount: 0,
      hasLockfile: false,
      hasTakosumiManifest: false,
      rotatableResources: [],
      manifests: [],
      violations,
    };
  }

  let checkout: { readonly repoDir: string; readonly cleanup: () => void };
  try {
    checkout = await checkoutSource(target.git, resolvedRef, resolvedCommit);
  } catch (error) {
    violations.push({
      code: "git_checkout_failed",
      message: error instanceof Error ? error.message : String(error),
    });
    return {
      id: target.id,
      git: target.git,
      modulePath,
      resolvedRef,
      resolvedCommit,
      ok: false,
      tfFileCount: 0,
      hasLockfile: false,
      hasTakosumiManifest: false,
      rotatableResources: [],
      manifests: [],
      violations,
    };
  }

  try {
    const audit = auditModuleDirectory(checkout.repoDir, modulePath);
    violations.push(...audit.violations);
    const artifactCheck = await verifyArtifactManifests(
      audit.artifactPins,
      fetchImpl,
      deps.artifactConcurrency ?? 6,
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
      hasTakosumiManifest: audit.hasTakosumiManifest,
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
  const visible = targets.filter(
    (item) => (item.availability ?? "visible") === "visible",
  );
  const skippedCount = targets.length - visible.length;
  const listings: ListingConformanceReport[] = [];
  for (const target of visible) {
    listings.push(await checkListingConformance(target, deps));
  }
  return {
    ok: visible.length > 0 && listings.every((report) => report.ok),
    checkedCount: listings.length,
    skippedCount,
    listings,
  };
}
