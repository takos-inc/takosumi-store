import type { Env } from "../types.ts";

export const SHARED_STAGING_STORE_ORIGIN = "https://store-staging.takosumi.com";
export const STAGING_GRANT_STATUS_TIMEOUT_MS = 2_000;

/**
 * The shared Store staging node checks the current Accounts invite policy on
 * every publisher-authenticated request. Other Store deployments do not use
 * this staging-only service binding.
 */
export async function isPublisherAllowedForOrigin(
  env: Env,
  origin: string,
  subject: string,
  timeoutMs = STAGING_GRANT_STATUS_TIMEOUT_MS,
): Promise<boolean> {
  let normalizedOrigin: string;
  try {
    normalizedOrigin = new URL(origin).origin;
  } catch {
    return false;
  }
  if (normalizedOrigin !== SHARED_STAGING_STORE_ORIGIN) return true;

  const service = env.FEDERATED_GRANT_STATUS;
  if (!service || typeof service.isStagingAccountAllowed !== "function") {
    return false;
  }
  if (!subject.trim()) return false;

  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const allowed = await Promise.race([
      service.isStagingAccountAllowed({ subject }),
      new Promise<false>((resolve) => {
        timeout = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
    return allowed === true;
  } catch {
    return false;
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}
