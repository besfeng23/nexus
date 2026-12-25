// Nexus — shared Global Constitution helpers (pure functions, zero network, zero secrets, zero deps).
// Single source of truth for /api/constitution/active and the worker-tick AI system prompt.
// Hash semantics match the constitution editor and /api/constitution/active exactly:
// SHA-256 (lowercase hex) of content_yaml with CRLF normalized to LF and trimmed.

import { createHash } from "node:crypto";

export const CONSTITUTION_HEADER_PREFIX = "[NEXUS GLOBAL CONSTITUTION v";

/** Lowercase hex SHA-256 of the normalized constitution YAML (CRLF -> LF, trimmed). */
export function computeConstitutionSha256(contentYaml) {
  const normalizedYaml = String(contentYaml ?? "").replace(/\r\n/g, "\n").trim();
  return createHash("sha256").update(normalizedYaml, "utf8").digest("hex");
}

/**
 * Verify a constitution_versions row against its stored content_sha256.
 * Returns { integrityVerified, computedSha256 }. Never throws on malformed rows.
 */
export function verifyConstitutionIntegrity(row) {
  if (!row || typeof row !== "object" || typeof row.content_yaml !== "string") {
    return { integrityVerified: false, computedSha256: null };
  }
  const computedSha256 = computeConstitutionSha256(row.content_yaml);
  const stored = typeof row.content_sha256 === "string" ? row.content_sha256.toLowerCase() : "";
  return { integrityVerified: stored !== "" && computedSha256 === stored, computedSha256 };
}

/** Exact header format previously inlined in /api/constitution/active (kept byte-for-byte). */
export function compileGlobalInstructionsHeader(row, integrityVerified) {
  const invariants = Array.isArray(row.compiled_json?.invariants)
    ? row.compiled_json.invariants
    : [];
  const lines = [
    `${CONSTITUTION_HEADER_PREFIX}${row.version}]`,
    `org_id: ${row.org_id}`,
    `content_sha256: ${row.content_sha256}`,
    `integrity_verified: ${integrityVerified ? "true" : "false"}`,
    `activated_by: ${row.activated_by ?? "unknown"}`,
    `activated_at: ${row.activated_at ?? "unknown"}`,
    `locked_invariants: ${invariants.join(", ") || "none"}`,
    `---`,
    String(row.content_yaml ?? "").trim(),
  ];
  return lines.join("\n");
}

/**
 * Compose the AI system prompt: global constitution header first, then the plan's system_prompt.
 * - plan prompt null/empty/whitespace -> global header alone
 * - plan prompt already starts with this exact global header -> returned unchanged (idempotent)
 */
export function composeSystemPrompt(globalHeader, planSystemPrompt) {
  const header = typeof globalHeader === "string" ? globalHeader : "";
  const plan = typeof planSystemPrompt === "string" ? planSystemPrompt.trim() : "";
  if (!plan) return header || null;
  if (!header) return plan;
  if (plan === header || plan.startsWith(header + "\n")) return plan;
  return `${header}\n\n${plan}`;
}

/**
 * Fail-closed decision for worker-tick before any AI call.
 * - no active row            -> { ok: false, code: "constitution_missing" }
 * - row present, bad hash    -> { ok: false, code: "constitution_integrity_failed" }
 * - row present, hash valid  -> { ok: true, code: null }
 */
export function shouldFailClosedOnConstitutionIntegrity(row, integrityVerified) {
  if (!row) return { ok: false, code: "constitution_missing" };
  if (integrityVerified !== true) return { ok: false, code: "constitution_integrity_failed" };
  return { ok: true, code: null };
}
