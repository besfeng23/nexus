import { createHash } from "crypto";
import { NextResponse } from "next/server";
import { verifyCronBearer } from "@/lib/cron-auth";
import { getNexusRpcConfig } from "@/lib/worker-auth";
import {
  fetchWorkerFleetStatus,
  reapExpiredWorkflowLeases,
  recordWorkerHeartbeat,
} from "@/lib/nexus-db";
import { routeAiCall, TIERS, type ReservationResult } from "@/lib/ai-router.mjs";
import {
  EUROBLEND_GUARDRAIL_RULE_ID,
  evaluateBrandGuardrails,
} from "@/lib/brand-guardrails.mjs";
import {
  NOMOTHEA_GUARDRAIL_RULES,
  NOMOTHEA_PROJECT_KEY,
  evaluateNomotheaGuardrails,
} from "@/lib/nomothea-guardrails.mjs";
import {
  SHA256_HEX_RE,
  buildMemoryEvidenceSummary,
} from "@/lib/memory-outbox.mjs";
import {
  compileGlobalInstructionsHeader,
  composeSystemPrompt,
  shouldFailClosedOnConstitutionIntegrity,
  verifyConstitutionIntegrity,
  type ConstitutionGateCode,
  type ConstitutionRowLike,
} from "@/lib/constitution.mjs";

const NOMOTHEA_POLICY_KEY = NOMOTHEA_GUARDRAIL_RULES.join("+");

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

const NO_STORE = { "Cache-Control": "no-store, max-age=0" };
const CRON_WORKER_ID = "vercel-cron-01";
const DEFAULT_ORG_ID = "mbanatao";
const CRON_LEASE_SECONDS = 120;
const CRON_AI_TIMEOUT_MS = 7_500;

async function callNexusRpcRaw(
  db: { url: string; key: string },
  name: string,
  payload: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const res = await fetch(`${db.url}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers: {
      apikey: db.key,
      Authorization: `Bearer ${db.key}`,
      "Content-Profile": "nexus",
      "Accept-Profile": "nexus",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
    cache: "no-store",
  });
  if (!res.ok) {
    throw new Error(`rpc_${name}_http_${res.status}`);
  }
  return (await res.json()) as Record<string, unknown>;
}

async function resolveProjectKey(
  db: { url: string; key: string },
  claim: Record<string, unknown>
): Promise<string | null> {
  if (typeof claim.project_key === "string" && claim.project_key.trim()) {
    return claim.project_key.trim().toLowerCase();
  }
  const projectId =
    typeof claim.project_id === "string" ? claim.project_id.trim() : "";
  if (!projectId) return null;
  try {
    const res = await fetch(
      `${db.url}/rest/v1/projects?select=project_key&id=eq.${encodeURIComponent(projectId)}&limit=1`,
      {
        headers: {
          apikey: db.key,
          Authorization: `Bearer ${db.key}`,
          "Accept-Profile": "nexus",
        },
        cache: "no-store",
      }
    );
    if (!res.ok) return null;
    const rows = (await res.json()) as Array<{ project_key?: string }>;
    const key = rows?.[0]?.project_key?.trim().toLowerCase();
    return key || null;
  } catch {
    return null;
  }
}

interface ConstitutionGate {
  ok: boolean;
  code: ConstitutionGateCode | null;
  row: ConstitutionRowLike | null;
  integrityVerified: boolean;
  computedSha256: string | null;
}

/**
 * Load the currently active Global Constitution for the org (same columns/order as
 * /api/constitution/active, plus an org_id filter so it stays multi-org safe) and verify its SHA-256.
 * Any read failure is treated as unavailable (fail closed; the AI model is not called).
 */
async function loadActiveConstitutionGate(
  db: { url: string; key: string },
  orgId: string
): Promise<ConstitutionGate> {
  try {
    const res = await fetch(
      `${db.url}/rest/v1/constitution_versions?select=id,org_id,version,status,content_yaml,compiled_json,content_sha256,activated_by,activated_at&org_id=eq.${encodeURIComponent(orgId)}&status=eq.active&order=activated_at.desc&limit=1`,
      {
        method: "GET",
        headers: {
          apikey: db.key,
          Authorization: `Bearer ${db.key}`,
          "Accept-Profile": "nexus",
          Accept: "application/json",
        },
        cache: "no-store",
      }
    );
    if (!res.ok) {
      return { ok: false, code: "constitution_unavailable", row: null, integrityVerified: false, computedSha256: null };
    }
    const rows = (await res.json()) as ConstitutionRowLike[];
    const row = Array.isArray(rows) && rows[0] ? rows[0] : null;
    if (!row) {
      return { ok: false, code: "constitution_missing", row: null, integrityVerified: false, computedSha256: null };
    }
    const { integrityVerified, computedSha256 } = verifyConstitutionIntegrity(row);
    const gate = shouldFailClosedOnConstitutionIntegrity(row, integrityVerified);
    return { ok: gate.ok, code: gate.code, row, integrityVerified, computedSha256 };
  } catch {
    return { ok: false, code: "constitution_unavailable", row: null, integrityVerified: false, computedSha256: null };
  }
}

function getRequiredBrandTerms(planBody: Record<string, unknown>): string[] {
  const raw = planBody.allowed_brand_terms ?? planBody.required_brand_terms;
  if (!Array.isArray(raw)) return [];
  return raw.map((t) => String(t ?? "").trim()).filter(Boolean);
}

function runSafeBuiltInCheck(
  projectKey: string | null,
  planBody: Record<string, unknown>
) {
  if (
    planBody.action === "dry_run_brand_guardrail_check" ||
    (projectKey === "euroblend" &&
      planBody.guardrail_rule === EUROBLEND_GUARDRAIL_RULE_ID)
  ) {
    const sample = String(planBody.sample_copy || "");
    const guard = evaluateBrandGuardrails({
      projectKey,
      text: sample,
      ruleId: EUROBLEND_GUARDRAIL_RULE_ID,
      requiredBrandTerms: getRequiredBrandTerms(planBody),
    });
    return {
      stepKey: "brand_guardrail_check",
      capabilityId: "nexus.guardrail.brand_check",
      passed: guard.ok,
      blockedReason: guard.reason,
      isEuroblendGuardrail: guard.applied,
      output: {
        checked_project: projectKey ?? String(planBody.target_project || "unknown"),
        rule_id: guard.rule_id,
        violations: guard.violations,
        passed: guard.ok,
      },
    };
  }

  if (projectKey === NOMOTHEA_PROJECT_KEY) {
    const guard = evaluateNomotheaGuardrails({
      projectKey,
      text: String(planBody.sample_copy || planBody.summary || planBody.prompt || ""),
      payload: planBody,
      citations: Array.isArray(planBody.citations) ? (planBody.citations as string[]) : undefined,
      sources: Array.isArray(planBody.sources) ? (planBody.sources as string[]) : undefined,
      auto_save_calendar: planBody.auto_save_calendar === true,
      lawyer_approved: planBody.lawyer_approved === true,
      unmasked_pii: planBody.unmasked_pii === true,
      requireCitations: planBody.require_citations !== false,
    });
    return {
      stepKey: "nomothea_guardrail_check",
      capabilityId: "nexus.guardrail.nomothea_check",
      passed: guard.ok,
      blockedReason: guard.reason,
      isEuroblendGuardrail: false,
      isNomotheaGuardrail: true,
      output: {
        checked_project: projectKey,
        rules_checked: guard.rules_checked,
        violations: guard.violations,
        passed: guard.ok,
      },
    };
  }

  return {
    stepKey: "cron_verified_readback",
    capabilityId: "nexus.worker.execute_step",
    passed: true,
    blockedReason: null as string | null,
    isEuroblendGuardrail: false,
    output: {
      handled_by: CRON_WORKER_ID,
      plan_action: typeof planBody.action === "string" ? planBody.action : "default",
      note: "Executed safely by cron tick and handed back for owner verification.",
    },
  };
}

async function handleWorkerTick(request: Request): Promise<NextResponse> {
  // Identical strict Bearer CRON_SECRET verification on both GET and POST (header only).
  const auth = verifyCronBearer(request);
  if (!auth.ok) {
    return NextResponse.json(
      { ok: false, error: "unauthorized" },
      { status: 401, headers: NO_STORE }
    );
  }

  const db = getNexusRpcConfig();
  if (!db) {
    return NextResponse.json(
      { ok: false, error: "db_unconfigured" },
      { status: 503, headers: NO_STORE }
    );
  }

  let reapedCount = 0;
  let deadLetteredCount = 0;
  let finalStatus: "idle" | "busy" | "paused" | "error" = "idle";
  let finalError: string | null = null;

  try {
    // 1. Check in heartbeat + authoritative expired-lease reaper (bounded retries -> Escalated)
    await recordWorkerHeartbeat({
      workerId: CRON_WORKER_ID,
      orgId: DEFAULT_ORG_ID,
      status: "idle",
      activeWorkflowId: null,
      lastError: null,
      metadata: { trigger: request.method === "GET" ? "vercel_cron" : "http_post" },
    });

    const reapRes = await reapExpiredWorkflowLeases(DEFAULT_ORG_ID, 25);
    reapedCount = reapRes.reaped_count;
    deadLetteredCount = reapRes.dead_lettered_count;
    const recoveredLeases = reapedCount + deadLetteredCount;

    // 2. Respect kill switch
    const fleet = await fetchWorkerFleetStatus(DEFAULT_ORG_ID);
    if (fleet.worker_pickup_paused) {
      finalStatus = "paused";
      await recordWorkerHeartbeat({
        workerId: CRON_WORKER_ID,
        orgId: DEFAULT_ORG_ID,
        status: "paused",
        activeWorkflowId: null,
        lastError: null,
        metadata: {
          reaped_count: reapedCount,
          dead_lettered_count: deadLetteredCount,
        },
      });
      return NextResponse.json(
        {
          ok: true,
          action: "paused",
          reaped_count: reapedCount,
          dead_lettered_count: deadLetteredCount,
          recovered_leases: recoveredLeases,
          worker_id: CRON_WORKER_ID,
        },
        { status: 200, headers: NO_STORE }
      );
    }

    // 3. Claim at most one authorized workflow (FOR UPDATE SKIP LOCKED)
    const claim = await callNexusRpcRaw(db, "claim_next_authorized_workflow", {
      p_org_id: DEFAULT_ORG_ID,
      p_worker_id: CRON_WORKER_ID,
      p_lease_seconds: CRON_LEASE_SECONDS,
    });

    const claimed = claim.claimed === true && typeof claim.workflow_id === "string";
    if (!claimed) {
      return NextResponse.json(
        {
          ok: true,
          action: "idle_no_work",
          reaped_count: reapedCount,
          dead_lettered_count: deadLetteredCount,
          recovered_leases: recoveredLeases,
          worker_id: CRON_WORKER_ID,
        },
        { status: 200, headers: NO_STORE }
      );
    }

    const workflowId = String(claim.workflow_id);
    const projectKey = await resolveProjectKey(db, claim);
    const planBody =
      claim.plan_body && typeof claim.plan_body === "object" && !Array.isArray(claim.plan_body)
        ? (claim.plan_body as Record<string, unknown>)
        : {};

    await recordWorkerHeartbeat({
      workerId: CRON_WORKER_ID,
      orgId: DEFAULT_ORG_ID,
      status: "busy",
      activeWorkflowId: workflowId,
      lastError: null,
      metadata: {
        reaped_count: reapedCount,
        dead_lettered_count: deadLetteredCount,
      },
    });

    const rawAiTier =
      typeof planBody.ai_tier === "string" ? planBody.ai_tier.trim().toLowerCase() : "";
    const isAiPlan = (TIERS as string[]).includes(rawAiTier);
    const claimOrgId =
      typeof claim.org_id === "string" && claim.org_id.trim() ? claim.org_id.trim() : DEFAULT_ORG_ID;

    let targetState: "Verifying" | "Completed" | "Blocked" | "Failed" = "Verifying";
    let stepStatus: "Completed" | "Blocked" | "Failed" = "Completed";
    let errorCode: string | null = null;
    let errorMessage: string | null = null;

    // Phase 8: evidence captured for the best-effort Memory outbox enqueue after completion.
    let memoryEvidence: {
      verificationSha256: string;
      stepKey: string;
      capabilityId: string;
      guardrail: Record<string, unknown> | null;
      costUsd: number;
      inputTokens: number | null;
      outputTokens: number | null;
    } | null = null;

    if (isAiPlan) {
      const prompt =
        typeof planBody.prompt === "string" && planBody.prompt.trim()
          ? planBody.prompt.trim()
          : typeof planBody.user_prompt === "string" && planBody.user_prompt.trim()
            ? planBody.user_prompt.trim()
            : "Reply with OK.";
      const planSystemPrompt =
        typeof planBody.system_prompt === "string" ? planBody.system_prompt : null;

      // Global Instructions: every AI run receives the active constitution header first.
      const constitutionGate = await loadActiveConstitutionGate(db, claimOrgId);
      const constitutionMeta = {
        constitution_version: constitutionGate.row?.version ?? null,
        constitution_sha256: constitutionGate.row?.content_sha256 ?? null,
        constitution_integrity_verified: constitutionGate.integrityVerified,
        constitution_injected: constitutionGate.ok,
      };
      const systemPrompt = constitutionGate.ok && constitutionGate.row
        ? composeSystemPrompt(
            compileGlobalInstructionsHeader(constitutionGate.row, true),
            planSystemPrompt
          )
        : planSystemPrompt;
      const maxOutputTokens = Number.isFinite(Number(planBody.max_output_tokens))
        ? Math.min(Math.max(Math.trunc(Number(planBody.max_output_tokens)), 16), 1024)
        : 256;

      let routingChains: unknown = null;
      try {
        const overview = await callNexusRpcRaw(db, "get_spend_routing_overview", {
          p_org_id: DEFAULT_ORG_ID,
        });
        const controls = overview?.controls as Record<string, unknown> | undefined;
        routingChains = controls?.routing_chains ?? null;
      } catch {
        routingChains = null;
      }

      // Fail closed: missing, tampered, or unreadable constitution => no AI call, zero spend.
      const aiRes = !constitutionGate.ok
        ? {
            outcome: "blocked" as const,
            reason: constitutionGate.code ?? "constitution_unavailable",
            text: null,
            provider: null,
            model: null,
            attempts: 0,
            inputTokens: 0,
            outputTokens: 0,
            estimated: false,
            costUsd: 0,
            trail: [],
          }
        : await routeAiCall({
        tier: rawAiTier,
        systemPrompt,
        userPrompt: prompt,
        maxOutputTokens,
        timeoutMs: CRON_AI_TIMEOUT_MS,
        routingChains,
        projectKey,
        projectPolicyGuard: projectKey
          ? async ({ provider, estimatedCostUsd }) => {
              const g = await callNexusRpcRaw(db, "check_project_runtime_guard", {
                p_project_key: projectKey,
                p_provider: provider,
                p_estimated_cost_usd: Number(estimatedCostUsd ?? 0),
              });
              return {
                allowed: g?.allowed === true,
                reason: typeof g?.reason === "string" ? g.reason : null,
              };
            }
          : undefined,
        reserveBudget: async (req) => {
          const r = (await callNexusRpcRaw(db, "reserve_ai_call_budget", {
            p_workflow_id: workflowId,
            p_worker_id: CRON_WORKER_ID,
            p_step_index: 0,
            p_tier: rawAiTier,
            p_estimated_cost: Number(req?.estimatedCostUsd ?? 0),
          })) as ReservationResult;
          if (r && r.routing_chains) routingChains = r.routing_chains;
          return r;
        },
        settleCall: async (rec) => {
          return (await callNexusRpcRaw(db, "settle_ai_call", {
            p_workflow_id: workflowId,
            p_worker_id: CRON_WORKER_ID,
            p_step_index: 0,
            p_tier: rec.tier,
            p_provider_key: rec.provider,
            p_model_id: rec.model,
            p_status: rec.status,
            p_http_status: rec.httpStatus,
            p_latency_ms: Math.max(0, Math.round(rec.latencyMs)),
            p_failover_reason: rec.failoverReason,
            p_input_tokens: rec.inputTokens,
            p_output_tokens: rec.outputTokens,
            p_estimated: rec.estimated,
            p_cost_usd: rec.costUsd,
            p_step_key: "cron_ai_step_0",
            p_detail: {},
          })) as { budget_paused?: boolean; reason?: string | null };
        },
      });

      if (aiRes.outcome === "budget_paused") {
        return NextResponse.json(
          {
            ok: true,
            action: "budget_paused",
            workflow_id: workflowId,
            reaped_count: reapedCount,
            dead_lettered_count: deadLetteredCount,
            recovered_leases: recoveredLeases,
            worker_id: CRON_WORKER_ID,
          },
          { status: 200, headers: NO_STORE }
        );
      }

      const aiOk = aiRes.outcome === "ok";
      const wantsEuroblendGuardrail =
        projectKey === "euroblend" &&
        planBody.guardrail_rule === EUROBLEND_GUARDRAIL_RULE_ID;

      const wantsNomotheaGuardrail = projectKey === NOMOTHEA_PROJECT_KEY;

      let guardrailResult: ReturnType<typeof evaluateBrandGuardrails> | null = null;
      if (aiOk && wantsEuroblendGuardrail) {
        guardrailResult = evaluateBrandGuardrails({
          projectKey,
          text: aiRes.text ?? "",
          ruleId: EUROBLEND_GUARDRAIL_RULE_ID,
          requiredBrandTerms: getRequiredBrandTerms(planBody),
        });
      }

      let nomotheaGuardrailResult: ReturnType<typeof evaluateNomotheaGuardrails> | null = null;
      if (aiOk && wantsNomotheaGuardrail) {
        nomotheaGuardrailResult = evaluateNomotheaGuardrails({
          projectKey,
          text: aiRes.text ?? "",
          payload: planBody,
          citations: Array.isArray(planBody.citations) ? (planBody.citations as string[]) : undefined,
          sources: Array.isArray(planBody.sources) ? (planBody.sources as string[]) : undefined,
          auto_save_calendar: planBody.auto_save_calendar === true,
          lawyer_approved: planBody.lawyer_approved === true,
          unmasked_pii: planBody.unmasked_pii === true,
          requireCitations: planBody.require_citations !== false,
        });
      }

      if (!constitutionGate.ok) {
        targetState = "Failed";
        stepStatus = "Failed";
        errorCode = constitutionGate.code ?? "constitution_unavailable";
        errorMessage = "Active Global Constitution missing, unreadable, or failed SHA-256 integrity; AI step not run.";
      } else if (!aiOk) {
        targetState = "Failed";
        stepStatus = "Failed";
        errorCode = aiRes.reason || "ai_step_failed";
        errorMessage = "Cron AI step did not succeed.";
      } else if (guardrailResult && !guardrailResult.ok) {
        targetState = "Blocked";
        stepStatus = "Blocked";
        errorCode = guardrailResult.reason || "brand_guardrail_violation";
        errorMessage = "Euroblend EUR-BRD-001 brand guardrail violation.";
      } else if (nomotheaGuardrailResult && !nomotheaGuardrailResult.ok) {
        targetState = "Blocked";
        stepStatus = "Blocked";
        errorCode = nomotheaGuardrailResult.reason || "nomothea_guardrail_violation";
        errorMessage = "Nomothea guardrail violation (NOM-PRV-001 / NOM-LEG-001 / NOM-CIT-001).";
      } else if ((guardrailResult && guardrailResult.ok) || (nomotheaGuardrailResult && nomotheaGuardrailResult.ok)) {
        targetState = "Completed";
        stepStatus = "Completed";
        errorCode = null;
        errorMessage = null;
      } else {
        targetState = "Verifying";
        stepStatus = "Completed";
        errorCode = null;
        errorMessage = null;
      }

      const proofSha = createHash("sha256")
        .update(
          JSON.stringify({
            workflow_id: workflowId,
            provider: aiRes.provider,
            model: aiRes.model,
            outcome: aiRes.outcome,
            cost_usd: aiRes.costUsd,
            guardrail: guardrailResult
              ? {
                  rule_id: guardrailResult.rule_id,
                  ok: guardrailResult.ok,
                  violations: guardrailResult.violations,
                  policy_key: EUROBLEND_GUARDRAIL_RULE_ID,
                }
              : nomotheaGuardrailResult
                ? {
                    rules_checked: nomotheaGuardrailResult.rules_checked,
                    ok: nomotheaGuardrailResult.ok,
                    violations: nomotheaGuardrailResult.violations,
                    policy_key: NOMOTHEA_POLICY_KEY,
                  }
                : null,
          })
        )
        .digest("hex");

      await callNexusRpcRaw(db, "record_workflow_step_event", {
        p_workflow_id: workflowId,
        p_worker_id: CRON_WORKER_ID,
        p_step_index: 0,
        // Phase 8: project guardrail AI steps are labelled symmetrically (Euroblend / Nomothea).
        p_step_key: wantsEuroblendGuardrail
          ? "euroblend_guardrail_ai_step_0"
          : wantsNomotheaGuardrail
            ? "nomothea_guardrail_ai_step_0"
            : "cron_ai_step_0",
        p_capability_id: wantsEuroblendGuardrail
          ? "nexus.guardrail.brand_check"
          : wantsNomotheaGuardrail
            ? "nexus.guardrail.nomothea_check"
            : "nexus.ai.route",
        p_state: stepStatus,
        p_provider_model_used:
          aiRes.provider && aiRes.model ? `${aiRes.provider}:${aiRes.model}` : null,
        p_cost_usd: aiRes.costUsd ?? 0,
        p_input_payload: {
          tier: rawAiTier,
          worker_id: CRON_WORKER_ID,
          guardrail_rule: wantsEuroblendGuardrail ? EUROBLEND_GUARDRAIL_RULE_ID : null,
          guardrail_rules: wantsNomotheaGuardrail ? [...NOMOTHEA_GUARDRAIL_RULES] : null,
          // Non-secret constitution metadata only (never the YAML or composed prompt).
          ...constitutionMeta,
        },
        p_output_payload: {
          outcome: aiRes.outcome,
          attempts: aiRes.attempts,
          input_tokens: aiRes.inputTokens,
          output_tokens: aiRes.outputTokens,
          constitution_injected: constitutionMeta.constitution_injected,
          constitution_version: constitutionMeta.constitution_version,
          // Phase 8: guardrail telemetry contract { ok, rules_checked, violations, policy_key } (existing fields kept).
          guardrail: guardrailResult
            ? {
                ...guardrailResult,
                rules_checked: [guardrailResult.rule_id ?? EUROBLEND_GUARDRAIL_RULE_ID],
                policy_key: EUROBLEND_GUARDRAIL_RULE_ID,
              }
            : nomotheaGuardrailResult
              ? { ...nomotheaGuardrailResult, policy_key: NOMOTHEA_POLICY_KEY }
              : null,
        },
        p_artifact_kind: "verification_bundle",
        p_artifact_sha256: proofSha,
      });
      memoryEvidence = {
        verificationSha256: proofSha,
        stepKey: wantsEuroblendGuardrail
          ? "euroblend_guardrail_ai_step_0"
          : wantsNomotheaGuardrail
            ? "nomothea_guardrail_ai_step_0"
            : "cron_ai_step_0",
        capabilityId: wantsEuroblendGuardrail
          ? "nexus.guardrail.brand_check"
          : wantsNomotheaGuardrail
            ? "nexus.guardrail.nomothea_check"
            : "nexus.ai.route",
        guardrail: guardrailResult
          ? {
              ok: guardrailResult.ok,
              rules_checked: [guardrailResult.rule_id ?? EUROBLEND_GUARDRAIL_RULE_ID],
              violations: guardrailResult.violations,
              policy_key: EUROBLEND_GUARDRAIL_RULE_ID,
            }
          : nomotheaGuardrailResult
            ? {
                ok: nomotheaGuardrailResult.ok,
                rules_checked: nomotheaGuardrailResult.rules_checked,
                violations: nomotheaGuardrailResult.violations,
                policy_key: NOMOTHEA_POLICY_KEY,
              }
            : null,
        costUsd: aiRes.costUsd ?? 0,
        inputTokens: aiRes.inputTokens ?? null,
        outputTokens: aiRes.outputTokens ?? null,
      };
    } else {
      const check = runSafeBuiltInCheck(projectKey, planBody);
      const proofSha = createHash("sha256")
        .update(JSON.stringify({ workflow_id: workflowId, step: check.stepKey, output: check.output }))
        .digest("hex");

      const isProjectGuardrail = Boolean(
        check.isEuroblendGuardrail ||
        ("isNomotheaGuardrail" in check && check.isNomotheaGuardrail)
      );
      if (!check.passed) {
        targetState = isProjectGuardrail ? "Blocked" : "Failed";
        stepStatus = isProjectGuardrail ? "Blocked" : "Failed";
        errorCode = check.blockedReason || "guardrail_check_failed";
        errorMessage = check.isEuroblendGuardrail
          ? "Euroblend EUR-BRD-001 brand guardrail violation."
          : isProjectGuardrail
            ? "Nomothea guardrail violation (NOM-PRV-001 / NOM-LEG-001 / NOM-CIT-001)."
            : "Built-in guardrail check failed.";
      } else {
        targetState = isProjectGuardrail ? "Completed" : "Verifying";
        stepStatus = "Completed";
        errorCode = null;
        errorMessage = null;
      }

      await callNexusRpcRaw(db, "record_workflow_step_event", {
        p_workflow_id: workflowId,
        p_worker_id: CRON_WORKER_ID,
        p_step_index: 0,
        p_step_key: check.stepKey,
        p_capability_id: check.capabilityId,
        p_state: stepStatus,
        p_provider_model_used: null,
        p_cost_usd: 0,
        p_input_payload: { worker_id: CRON_WORKER_ID, plan_action: planBody.action ?? "default" },
        p_output_payload: check.output,
        p_artifact_kind: check.isEuroblendGuardrail ? "verification_bundle" : "readback",
        p_artifact_sha256: proofSha,
      });
      if (check.isEuroblendGuardrail) {
        memoryEvidence = {
          verificationSha256: proofSha,
          stepKey: check.stepKey,
          capabilityId: check.capabilityId,
          guardrail: {
            ok: check.passed,
            rules_checked: [EUROBLEND_GUARDRAIL_RULE_ID],
            violations: Array.isArray(check.output.violations) ? check.output.violations : [],
            policy_key: EUROBLEND_GUARDRAIL_RULE_ID,
          },
          costUsd: 0,
          inputTokens: null,
          outputTokens: null,
        };
      }
    }

    const completion = await callNexusRpcRaw(db, "complete_or_fail_workflow", {
      p_workflow_id: workflowId,
      p_worker_id: CRON_WORKER_ID,
      p_target_state: targetState,
      p_error_code: errorCode,
      p_error_message: errorMessage,
    });

    // Phase 8: best-effort decoupled Memory outbox enqueue. Never fails or rolls back the completed workflow.
    if (
      targetState === "Completed" &&
      completion?.state === "Completed" &&
      memoryEvidence &&
      SHA256_HEX_RE.test(memoryEvidence.verificationSha256)
    ) {
      try {
        const summary = buildMemoryEvidenceSummary({
          projectKey,
          verificationSha256: memoryEvidence.verificationSha256,
          stepKey: memoryEvidence.stepKey,
          capabilityId: memoryEvidence.capabilityId,
          guardrail: memoryEvidence.guardrail,
          citations: Array.isArray(planBody.citations) ? planBody.citations : [],
          clientRef: typeof planBody.client_id === "string" ? planBody.client_id : null,
          costUsd: memoryEvidence.costUsd,
          latencyMs: null,
          inputTokens: memoryEvidence.inputTokens,
          outputTokens: memoryEvidence.outputTokens,
          workerId: CRON_WORKER_ID,
        });
        await callNexusRpcRaw(db, "enqueue_memory_evidence_candidate", {
          p_workflow_id: workflowId,
          p_artifact_kind: "verification_bundle",
          p_verification_sha256: memoryEvidence.verificationSha256,
          p_summary_payload: summary,
        });
      } catch (err) {
        console.warn(
          "nexus_memory_outbox_enqueue_skipped",
          workflowId,
          err instanceof Error ? err.message : "unknown"
        );
      }
    }

    return NextResponse.json(
      {
        ok: true,
        action: "executed",
        workflow_id: workflowId,
        target_state: targetState,
        reaped_count: reapedCount,
        dead_lettered_count: deadLetteredCount,
        recovered_leases: recoveredLeases,
        worker_id: CRON_WORKER_ID,
      },
      { status: 200, headers: NO_STORE }
    );
  } catch {
    finalStatus = "error";
    finalError = "worker_tick_failed";
    return NextResponse.json(
      {
        ok: false,
        error: "worker_tick_failed",
        reaped_count: reapedCount,
        dead_lettered_count: deadLetteredCount,
        worker_id: CRON_WORKER_ID,
      },
      { status: 500, headers: NO_STORE }
    );
  } finally {
    try {
      await recordWorkerHeartbeat({
        workerId: CRON_WORKER_ID,
        orgId: DEFAULT_ORG_ID,
        status: finalStatus,
        activeWorkflowId: null,
        lastError: finalError,
        metadata: {
          reaped_count: reapedCount,
          dead_lettered_count: deadLetteredCount,
        },
      });
    } catch {
      // Best-effort heartbeat reset; never leak internal errors.
    }
  }
}

export async function GET(request: Request) {
  return handleWorkerTick(request);
}

export async function POST(request: Request) {
  return handleWorkerTick(request);
}
