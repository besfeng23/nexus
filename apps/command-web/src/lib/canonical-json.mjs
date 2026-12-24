// @ts-nocheck
// Nexus canonical JSON serialization — single shared implementation.
// Used by apps/command-web/src/lib/canonical-hash.ts (Approval Inbox hash verification, workflow staging)
// and by scripts/stage-plan.mjs. Do not fork this logic.
//
// Spec:
// - Objects: keys sorted lexicographically (UTF-16 code unit order),
//   compact separators (":" and ","), no whitespace.
// - Arrays: original element order preserved, elements recursively canonicalized.
// - Numbers/booleans/strings/null: JSON.stringify() representation.

export function canonicalizeJson(value) {
  if (value === null || typeof value === "boolean" || typeof value === "number" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const record = value;
    const keys = Object.keys(record).sort();
    const pairs = keys
      .filter((k) => record[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalizeJson(record[k])}`);
    return `{${pairs.join(",")}}`;
  }
  throw new Error(`Unsupported value type in canonicalizeJson: ${typeof value}`);
}

export const PLAN_HASH_RE = /^[0-9a-f]{64}$/;
