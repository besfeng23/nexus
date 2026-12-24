import { createHash, timingSafeEqual } from "crypto";

export type CronAuthResult =
  | { ok: true }
  | { ok: false; status: 401; error: string };

/**
 * Constant-time SHA-256 Bearer token check against an expected CRON_SECRET.
 * Header-only (never accepts query string parameters). Strictly fail-closed
 * when CRON_SECRET is unset, empty, missing, or mismatched.
 */
export function verifyCronSecretHeader(
  authHeader: string | null | undefined,
  expectedSecret: string | null | undefined
): CronAuthResult {
  const expected = (expectedSecret ?? "").trim();
  if (!expected) {
    return { ok: false, status: 401, error: "unauthorized" };
  }

  const header = (authHeader ?? "").trim();
  if (!header.startsWith("Bearer ")) {
    return { ok: false, status: 401, error: "unauthorized" };
  }

  const provided = header.slice(7).trim();
  if (!provided) {
    return { ok: false, status: 401, error: "unauthorized" };
  }

  const expectedDigest = createHash("sha256").update(expected, "utf8").digest();
  const providedDigest = createHash("sha256").update(provided, "utf8").digest();
  if (!timingSafeEqual(expectedDigest, providedDigest)) {
    return { ok: false, status: 401, error: "unauthorized" };
  }

  return { ok: true };
}

export function verifyCronBearer(request: Request): CronAuthResult {
  return verifyCronSecretHeader(
    request.headers.get("authorization"),
    process.env.CRON_SECRET
  );
}
