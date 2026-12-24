// Nexus Phase 6 — Strict URL ?project= filter validator (fail-closed, HTTP 400 on invalid/unknown).

export const KNOWN_PROJECT_KEYS = Object.freeze([
  "mcpmaster-pandoras-box",
  "euroblend",
  "nomothea",
]);

export const PROJECT_FILTER_PILLS = Object.freeze([
  { key: null, label: "All" },
  { key: "mcpmaster-pandoras-box", label: "Pandora" },
  { key: "euroblend", label: "Euroblend" },
  { key: "nomothea", label: "Nomothea" },
]);

const PROJECT_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/**
 * Strictly validate an optional ?project= query parameter.
 * - null / undefined / "" / "all" -> { ok: true, projectKey: null }
 * - invalid chars, path traversal, SQLi, uppercase, or unknown project -> { ok: false, status: 400, error: "invalid_project_key" }
 */
export function validateProjectFilterKey(raw, allowedKeys = KNOWN_PROJECT_KEYS) {
  if (raw === null || raw === undefined) {
    return { ok: true, projectKey: null };
  }
  if (typeof raw !== "string") {
    return { ok: false, status: 400, error: "invalid_project_key" };
  }
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "all") {
    return { ok: true, projectKey: null };
  }
  if (!PROJECT_KEY_RE.test(trimmed)) {
    return { ok: false, status: 400, error: "invalid_project_key" };
  }
  const allowed = Array.isArray(allowedKeys) && allowedKeys.length > 0
    ? allowedKeys
    : KNOWN_PROJECT_KEYS;
  if (!allowed.includes(trimmed)) {
    return { ok: false, status: 400, error: "unknown_project_key" };
  }
  return { ok: true, projectKey: trimmed };
}
