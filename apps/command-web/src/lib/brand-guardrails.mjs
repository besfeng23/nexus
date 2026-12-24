// Nexus Phase 5 — Project-scoped brand guardrail evaluator (EUR-BRD-001).
// Strictly scoped to projectKey === "euroblend": NEVER evaluates or blocks other projects.

export const EUROBLEND_GUARDRAIL_RULE_ID = "EUR-BRD-001";

const FORBIDDEN_PATTERNS = [
  { code: "forbidden_term:Croillo", regex: /\bcroillo\b/i },
  { code: "forbidden_term:1064", regex: /(?<![0-9a-z])1[,.]?064(?![0-9a-z])/i },
];

const COLD_BEVERAGE_PATTERNS = [
  { code: "cold_beverage_term:iced", regex: /\biced\b/i },
  { code: "cold_beverage_term:cold_brew", regex: /\bcold[\s-]+brew\b/i },
  { code: "cold_beverage_term:frappe", regex: /\bfrapp[eé]s?\b/i },
  { code: "cold_beverage_term:slush", regex: /\bslush(?:y|ies|es)?\b/i },
  { code: "cold_beverage_term:milkshake", regex: /\bmilkshakes?\b/i },
  { code: "cold_beverage_term:smoothie", regex: /\bsmoothies?\b/i },
  { code: "cold_beverage_term:chilled", regex: /\bchilled\b/i },
];

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Evaluate Euroblend EUR-BRD-001 brand guardrails.
 * - Strictly scoped to projectKey === "euroblend" (case-insensitive trimmed).
 * - Non-euroblend projects always pass with applied: false.
 */
export function evaluateBrandGuardrails(params) {
  const projectKey = String(params?.projectKey ?? "").trim().toLowerCase();
  if (projectKey !== "euroblend") {
    return {
      ok: true,
      applied: false,
      rule_id: null,
      violations: [],
      reason: null,
    };
  }

  const ruleId = String(params?.ruleId ?? EUROBLEND_GUARDRAIL_RULE_ID).trim() || EUROBLEND_GUARDRAIL_RULE_ID;
  if (ruleId !== EUROBLEND_GUARDRAIL_RULE_ID) {
    return {
      ok: true,
      applied: false,
      rule_id: ruleId,
      violations: [],
      reason: null,
    };
  }

  const text = String(params?.text ?? "");
  const violations = [];

  for (const rule of FORBIDDEN_PATTERNS) {
    if (rule.regex.test(text)) {
      violations.push(rule.code);
    }
  }

  for (const rule of COLD_BEVERAGE_PATTERNS) {
    if (rule.regex.test(text)) {
      violations.push(rule.code);
    }
  }

  const requiredBrandTerms = Array.isArray(params?.requiredBrandTerms)
    ? params.requiredBrandTerms.map((t) => String(t ?? "").trim()).filter(Boolean)
    : [];

  for (const term of requiredBrandTerms) {
    const re = new RegExp(`\\b${escapeRegex(term)}\\b`, "i");
    if (!re.test(text)) {
      violations.push(`missing_required_term:${term}`);
    }
  }

  const ok = violations.length === 0;
  return {
    ok,
    applied: true,
    rule_id: EUROBLEND_GUARDRAIL_RULE_ID,
    violations,
    reason: ok ? null : "brand_guardrail_violation",
  };
}
