// Nexus Phase 8 — sanitized Memory evidence summary builder + backup-tier worker classification.
// Pure functions, zero network, zero secrets. Used by worker-tick, /api/memory/outbox and /api/worker/health.

export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

// Backup-tier workers: throttled/secondary triggers. A stale backup never degrades the fleet
// while a primary worker is fresh.
export const BACKUP_WORKER_IDS = Object.freeze(["gha-nexus-worker-01"]);

const SAFE_KEY_RE = /^[A-Za-z0-9_.:+-]{1,64}$/;
const SAFE_TOKEN_RE = /^[A-Za-z0-9_.:+-]{1,80}$/;
const SAFE_PROJECT_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const REDACTED_CLIENT_RE = /^CLIENT_REDACTED_[A-Z0-9_]{1,32}$/;
const CITATION_KEY_RE = /^[A-Za-z0-9 .,:;()\/_-]{1,120}$/;
const SECRET_LIKE_RE =
  /(sk-[A-Za-z0-9]|AKIA[0-9A-Z]{12}|gh[pousr]_[A-Za-z0-9]|eyJ[A-Za-z0-9_-]{10,}\.|-----BEGIN|service_role|bearer\s|password|secret|api[_-]?key|(?<![a-z0-9_])tokens?\b)/i;
const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i;
const AWS_RE = /\b(aws|amazonaws|arn:aws|s3:\/\/|lambda|ec2|bedrock)\b/i;

function safeString(value, re) {
  if (typeof value !== "string") return null;
  const s = value.trim();
  if (!re.test(s)) return null;
  if (SECRET_LIKE_RE.test(s) || EMAIL_RE.test(s) || AWS_RE.test(s)) return null;
  return s;
}

function safeNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function safeTokenList(value, max = 20) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    const s = safeString(item, SAFE_TOKEN_RE);
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * Build an allowlisted, sanitized summary for nexus.memory_evidence_outbox.
 * Never copies prompts, AI output text, owner names, client identifiers (except CLIENT_REDACTED_*),
 * secrets, or cloud-provider references.
 */
export function buildMemoryEvidenceSummary(input) {
  const i = input && typeof input === "object" ? input : {};
  const summary = {
    schema: "nexus.memory_evidence.v1",
    project_key: safeString(i.projectKey, SAFE_PROJECT_RE),
    final_state: "Completed",
    artifact_kind: "verification_bundle",
    verification_sha256: typeof i.verificationSha256 === "string" && SHA256_HEX_RE.test(i.verificationSha256)
      ? i.verificationSha256
      : null,
    step_key: safeString(i.stepKey, SAFE_KEY_RE),
    capability_id: safeString(i.capabilityId, SAFE_KEY_RE),
    guardrail: null,
    citation_keys: [],
    client_ref: null,
    cost_usd: safeNumber(i.costUsd) ?? 0,
    latency_ms: i.latencyMs === null || i.latencyMs === undefined ? null : safeNumber(i.latencyMs),
    input_tokens: safeNumber(i.inputTokens),
    output_tokens: safeNumber(i.outputTokens),
    worker_id: safeString(i.workerId, SAFE_KEY_RE),
  };

  const g = i.guardrail && typeof i.guardrail === "object" ? i.guardrail : null;
  if (g) {
    summary.guardrail = {
      ok: g.ok === true,
      rules_checked: safeTokenList(g.rules_checked),
      violations: safeTokenList(g.violations),
      policy_key: safeString(g.policy_key, SAFE_KEY_RE),
    };
  }

  if (Array.isArray(i.citations)) {
    for (const c of i.citations) {
      const s = safeString(c, CITATION_KEY_RE);
      if (s && !summary.citation_keys.includes(s)) summary.citation_keys.push(s);
      if (summary.citation_keys.length >= 20) break;
    }
  }

  if (typeof i.clientRef === "string" && REDACTED_CLIENT_RE.test(i.clientRef.trim())) {
    summary.client_ref = i.clientRef.trim();
  }

  return summary;
}

/** Defense-in-depth scan: returns true when a serialized payload contains secret/PII/AWS-looking text. */
export function summaryContainsSensitiveText(summary) {
  const text = JSON.stringify(summary ?? null);
  return SECRET_LIKE_RE.test(text) || EMAIL_RE.test(text) || AWS_RE.test(text) || /"(prompt|system_prompt|user_prompt|text|output_text|owner_display)"\s*:/.test(text);
}

/** Sanitize rows returned by nexus.list_pending_memory_outbox before owner readback. */
export function sanitizeOutboxItems(items) {
  if (!Array.isArray(items)) return [];
  return items.map((row) => {
    const r = row && typeof row === "object" ? row : {};
    const payload = r.summary_payload && typeof r.summary_payload === "object" ? r.summary_payload : {};
    return {
      id: typeof r.id === "string" ? r.id : null,
      workflow_id: typeof r.workflow_id === "string" ? r.workflow_id : null,
      project_key: safeString(r.project_key, SAFE_PROJECT_RE),
      artifact_kind: safeString(r.artifact_kind, SAFE_KEY_RE),
      verification_sha256:
        typeof r.verification_sha256 === "string" && SHA256_HEX_RE.test(r.verification_sha256)
          ? r.verification_sha256
          : null,
      status: safeString(r.status, SAFE_KEY_RE),
      attempt_count: safeNumber(r.attempt_count) ?? 0,
      created_at: typeof r.created_at === "string" ? r.created_at : null,
      summary_payload: summaryContainsSensitiveText(payload) ? { redacted: true } : payload,
    };
  });
}

export function workerTier(workerId) {
  return BACKUP_WORKER_IDS.includes(String(workerId ?? "")) ? "backup" : "primary";
}

/**
 * Annotate /api/worker/health workers with tier and downgrade a stale backup worker to "info"
 * when at least one primary worker is fresh.
 */
export function classifyWorkerFleet(workers) {
  const list = Array.isArray(workers) ? workers : [];
  const annotated = list.map((w) => {
    const tier = workerTier(w?.worker_id);
    return { ...w, tier, is_backup: tier === "backup" };
  });
  const primaryFresh = annotated.some((w) => w.tier === "primary" && w.is_stale === false);
  const anyFresh = annotated.some((w) => w.is_stale === false);
  const withStatus = annotated.map((w) => {
    let alert_level = "ok";
    if (w.is_stale === true) {
      alert_level = w.tier === "backup" && primaryFresh ? "info" : "warning";
    }
    return { ...w, alert_level };
  });
  const fleet_status = annotated.length === 0 ? "unknown" : anyFresh ? "healthy" : "degraded";
  return { workers: withStatus, fleet_status, primary_fresh: primaryFresh };
}
