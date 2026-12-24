// Nexus Phase 6 — Project-scoped Nomothea legal/privacy guardrail evaluator.
// Strictly scoped to projectKey === "nomothea": NEVER evaluates or blocks other projects.
// Strictly Gemini 3.x routing (forbid_aws_connectors = true).

export const NOMOTHEA_PROJECT_KEY = "nomothea";
export const NOMOTHEA_GUARDRAIL_RULES = Object.freeze([
  "NOM-PRV-001",
  "NOM-LEG-001",
  "NOM-CIT-001",
]);

const PII_PATTERNS = [
  {
    code: "NOM-PRV-001:unmasked_email",
    regex: /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i,
  },
  {
    code: "NOM-PRV-001:unmasked_ph_mobile",
    regex: /(?<!\d)(?:\+63|0)9\d{2}[\s-]?\d{3}[\s-]?\d{4}(?!\d)/,
  },
  {
    code: "NOM-PRV-001:unmasked_ph_tin",
    regex: /\b\d{3}-\d{3}-\d{3}(?:-\d{3})?\b/,
  },
  {
    code: "NOM-PRV-001:unmasked_ph_sss",
    regex: /\b\d{2}-\d{7}-\d\b/,
  },
  {
    code: "NOM-PRV-001:unmasked_ph_philhealth",
    regex: /\b\d{2}-\d{9}-\d\b/,
  },
  {
    code: "NOM-PRV-001:unmasked_passport",
    regex: /\bpassport\s*(?:no\.?|number|#|:)?\s*[A-Z]{1,2}\d{7}[A-Z]?\b/i,
  },
];

function collectText(params) {
  const parts = [];
  if (typeof params?.text === "string" && params.text) parts.push(params.text);
  if (typeof params?.summary === "string" && params.summary) parts.push(params.summary);
  if (typeof params?.prompt === "string" && params.prompt) parts.push(params.prompt);
  if (params?.payload && typeof params.payload === "object") {
    try {
      parts.push(JSON.stringify(params.payload));
    } catch {
      // ignore non-serializable payload
    }
  }
  return parts.join("\n");
}

function normalizeCitations(params) {
  const out = [];
  const candidates = [
    params?.citations,
    params?.sources,
    params?.payload?.citations,
    params?.payload?.sources,
  ];
  for (const list of candidates) {
    if (Array.isArray(list)) {
      for (const item of list) {
        const s = String(item ?? "").trim();
        if (s.length > 0) out.push(s);
      }
    }
  }
  return out;
}

/**
 * Evaluate Nomothea deterministic guardrails (NOM-PRV-001, NOM-LEG-001, NOM-CIT-001).
 * - Strictly scoped to projectKey === "nomothea" (case-insensitive trimmed).
 * - Any other project returns { ok: true, skipped: true, applied: false, ... }.
 * - Fails closed on nomothea when any rule is violated.
 */
export function evaluateNomotheaGuardrails(params) {
  const projectKey = String(params?.projectKey ?? params?.project_key ?? "")
    .trim()
    .toLowerCase();

  if (projectKey !== NOMOTHEA_PROJECT_KEY) {
    return {
      ok: true,
      skipped: true,
      applied: false,
      projectKey,
      rules_checked: [],
      violations: [],
      reason: null,
    };
  }

  const violations = [];
  const combinedText = collectText(params);

  // NOM-PRV-001: Mask client names and identifiers before AI analysis
  const explicitUnmasked =
    params?.unmasked_pii === true ||
    params?.unmaskedPii === true ||
    params?.client_name_unmasked === true ||
    params?.payload?.unmasked_pii === true ||
    params?.payload?.client_name_unmasked === true;

  if (explicitUnmasked) {
    violations.push("NOM-PRV-001:explicit_unmasked_pii");
  }

  for (const rule of PII_PATTERNS) {
    if (rule.regex.test(combinedText)) {
      violations.push(rule.code);
    }
  }

  // NOM-LEG-001: Require explicit lawyer approval before calendar deadline saves
  const autoSaveCalendar =
    params?.auto_save_calendar === true ||
    params?.autoSaveCalendar === true ||
    params?.payload?.auto_save_calendar === true ||
    params?.action === "calendar.deadline.write";

  const lawyerApproved =
    params?.lawyer_approved === true ||
    params?.lawyerApproved === true ||
    params?.payload?.lawyer_approved === true;

  if (autoSaveCalendar && !lawyerApproved) {
    violations.push("NOM-LEG-001:lawyer_approval_required_for_calendar_save");
  }

  // NOM-CIT-001: Require verifiable source citations on AI-extracted dates and rules
  const requireCitations = params?.requireCitations !== false && params?.require_citations !== false;
  if (requireCitations) {
    const citations = normalizeCitations(params);
    if (citations.length === 0) {
      violations.push("NOM-CIT-001:missing_verifiable_citations");
    }
  }

  const ok = violations.length === 0;
  return {
    ok,
    skipped: false,
    applied: true,
    projectKey: NOMOTHEA_PROJECT_KEY,
    rules_checked: [...NOMOTHEA_GUARDRAIL_RULES],
    violations,
    reason: ok ? null : "nomothea_guardrail_violation",
  };
}
