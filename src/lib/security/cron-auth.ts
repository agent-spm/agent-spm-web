import { createHash, timingSafeEqual } from "node:crypto";

/**
 * Constant-time Bearer token comparison for cron/internal machine endpoints.
 * Hashing both values normalizes lengths before timingSafeEqual so short/empty tokens
 * cannot throw or reveal secret length via timing.
 */
export function verifyBearerSecret(
  authorizationHeader: string | null | undefined,
  expectedSecret: string | null | undefined
): boolean {
  if (!expectedSecret || !expectedSecret.trim()) {
    return false;
  }
  if (!authorizationHeader || !authorizationHeader.startsWith("Bearer ")) {
    return false;
  }

  const provided = authorizationHeader.slice("Bearer ".length).trim();
  if (!provided) {
    return false;
  }

  const a = createHash("sha256").update(provided, "utf8").digest();
  const b = createHash("sha256").update(expectedSecret.trim(), "utf8").digest();
  return timingSafeEqual(a, b);
}
