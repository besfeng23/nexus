/**
 * Canonical JSON serialization + SHA-256 plan hash verification.
 *
 * Spec:
 * - Objects: keys sorted lexicographically (UTF-16 code unit order),
 *   compact separators (":" and ","), no whitespace.
 * - Arrays: original element order preserved, elements recursively canonicalized.
 * - Numbers/booleans/strings/null: JSON.stringify() representation.
 *   Note: integers (e.g. 0, not 0.0) are canonical across JS, Python, and Postgres jsonb.
 * - Digest: lowercase hex SHA-256 of UTF-8 bytes of canonical JSON string.
 *
 * canonicalizeJson lives in ./canonical-json.mjs so scripts/stage-plan.mjs shares the exact same implementation.
 */

import { canonicalizeJson as canonicalizeJsonShared } from "./canonical-json.mjs";

export function canonicalizeJson(value: unknown): string {
  return canonicalizeJsonShared(value);
}

export async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const view = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < view.length; i += 1) {
    hex += view[i].toString(16).padStart(2, "0");
  }
  return hex;
}

export async function computePlanHash(planBody: unknown): Promise<string> {
  return sha256Hex(canonicalizeJson(planBody));
}

export async function verifyPlanHash(
  planBody: unknown,
  expectedHash: string
): Promise<{ valid: boolean; computedHash: string }> {
  const computedHash = await computePlanHash(planBody);
  return {
    valid: computedHash === expectedHash.trim().toLowerCase(),
    computedHash,
  };
}
