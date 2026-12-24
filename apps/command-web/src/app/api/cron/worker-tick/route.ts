import { createHash } from "crypto";
import { NextResponse } from "next/server";
import { verifyCronBearer } from "@/lib/cron-auth";
import { getNexusRpcConfig } from "@/lib/worker-auth";
import {
  fetchWorkerFleetStatus,
  recordWorkerHeartbeat,
  recoverExpiredLeases,
} from "@/lib/nexus-db";
import { routeAiCall, TIERS, type ReservationResult } from "@/lib/ai-router.mjs";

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

function runSafeBuiltInCheck(planBody: Record<string, unknown>) {
  if (planBody.action === "dry_run_brand_guardrail_check") {
    const sample = String(planBody.sample_copy || "");
    const lower = sample.toLowerCase();
    const violations: string[] = [];
    if (lower.includes("croillo")) violations.push("forbidden_term:Croillo");
    if (lower.includes("1064")) violations.push("forbidden_term:1064");
    if (!lower.includes("criollo")) violations.push("missing_required_term:Criollo");
    return {
      stepKey: "brand_guardrail_check",
      capabilityId: "nexus.guardrail.brand_check",
      passed: violations.length === 0,
      output: {
        checked_project: String(planBody.target_project || "unknown"),
        violations,
        passed: violations.length === 0,
      },
    };
  }

  return {
    stepKey: "cron_verified_readback",
    capabilityId: "nexus.worker.execute_step",
    passed: true,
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

  let recoveredLeases = 0;
  let finalStatus: "idle" | "busy" | "paused" | "error" = "idle";
  let finalError: string | null = null;

  try {
    // 1. Check in heartbeat + recover expired leases
    await recordWorkerHeartbeat({
      workerId: CRON_WORKER_ID,
      orgId: DEFAULT_ORG_ID,
      status: "idle",
      activeWorkflowId: null,
      lastError: null,
      metadata: { trigger: request.method === "GET" ? "vercel_cron" : "http_post" },
    });

    const recovered = await recoverExpiredLeases(DEFAULT_ORG_ID, 25);
    recoveredLeases = Array.isArray(recovered) ? recovered.length : 0;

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
        metadata: { recovered_leases: recoveredLeases },
      });
      return NextResponse.json(
        {
          ok: true,
          action: "paused",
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
          recovered_leases: recoveredLeases,
          worker_id: CRON_WORKER_ID,
        },
        { status: 200, headers: NO_STORE }
      );
    }

    const workflowId = String(claim.workflow_id);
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
      metadata: { recovered_leases: recoveredLeases },
    });

    const rawAiTier =
      typeof planBody.ai_tier === "string" ? planBody.ai_tier.trim().toLowerCase() : "";
    const isAiPlan = (TIERS as string[]).includes(rawAiTier);

    let targetState: "Verifying" | "Failed" = "Verifying";
    let stepStatus = "completed";
    let errorCode: string | null = null;
    let errorMessage: string | null = null;

    if (isAiPlan) {
      const prompt =
        typeof planBody.prompt === "string" && planBody.prompt.trim()
          ? planBody.prompt.trim()
          : typeof planBody.user_prompt === "string" && planBody.user_prompt.trim()
            ? planBody.user_prompt.trim()
            : "Reply with OK.";
      const systemPrompt =
        typeof planBody.system_prompt === "string" ? planBody.system_prompt : null;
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

      const aiRes = await routeAiCall({
        tier: rawAiTier,
        systemPrompt,
        userPrompt: prompt,
        maxOutputTokens,
        timeoutMs: CRON_AI_TIMEOUT_MS,
        routingChains,
        reserveBudget: async () => {
          const r = (await callNexusRpcRaw(db, "reserve_ai_call_budget", {
            p_workflow_id: workflowId,
            p_worker_id: CRON_WORKER_ID,
            p_step_index: 0,
            p_tier: rawAiTier,
            p_estimated_cost: 0,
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
        // Already transitioned to Paused by reserve/settle RPC; do not overwrite state.
        return NextResponse.json(
          {
            ok: true,
            action: "budget_paused",
            workflow_id: workflowId,
            recovered_leases: recoveredLeases,
            worker_id: CRON_WORKER_ID,
          },
          { status: 200, headers: NO_STORE }
        );
      }

      const proofSha = createHash("sha256")
        .update(
          JSON.stringify({
            workflow_id: workflowId,
            provider: aiRes.provider,
            model: aiRes.model,
            outcome: aiRes.outcome,
            cost_usd: aiRes.costUsd,
          })
        )
        .digest("hex");

      const ok = aiRes.outcome === "ok";
      targetState = ok ? "Verifying" : "Failed";
      stepStatus = ok ? "completed" : "failed";
      errorCode = ok ? null : aiRes.reason || "ai_step_failed";
      errorMessage = ok ? null : "Cron AI step did not succeed.";

      await callNexusRpcRaw(db, "record_workflow_step_event", {
        p_workflow_id: workflowId,
        p_worker_id: CRON_WORKER_ID,
        p_step_index: 0,
        p_step_key: "cron_ai_step_0",
        p_capability_id: "nexus.ai.route",
        p_state: stepStatus,
        p_provider_model_used:
          aiRes.provider && aiRes.model ? `${aiRes.provider}:${aiRes.model}` : null,
        p_cost_usd: aiRes.costUsd ?? 0,
        p_input_payload: { tier: rawAiTier, worker_id: CRON_WORKER_ID },
        p_output_payload: {
          outcome: aiRes.outcome,
          attempts: aiRes.attempts,
          input_tokens: aiRes.inputTokens,
          output_tokens: aiRes.outputTokens,
        },
        p_artifact_kind: "cron_ai_execution_proof",
        p_artifact_sha256: proofSha,
      });
    } else {
      const check = runSafeBuiltInCheck(planBody);
      const proofSha = createHash("sha256")
        .update(JSON.stringify({ workflow_id: workflowId, step: check.stepKey, output: check.output }))
        .digest("hex");

      targetState = check.passed ? "Verifying" : "Failed";
      stepStatus = check.passed ? "completed" : "failed";
      errorCode = check.passed ? null : "guardrail_check_failed";
      errorMessage = check.passed ? null : "Built-in guardrail check failed.";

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
        p_artifact_kind: "cron_step_execution_proof",
        p_artifact_sha256: proofSha,
      });
    }

    await callNexusRpcRaw(db, "complete_or_fail_workflow", {
      p_workflow_id: workflowId,
      p_worker_id: CRON_WORKER_ID,
      p_target_state: targetState,
      p_error_code: errorCode,
      p_error_message: errorMessage,
    });

    return NextResponse.json(
      {
        ok: true,
        action: "executed",
        workflow_id: workflowId,
        target_state: targetState,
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
        recovered_leases: recoveredLeases,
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
        metadata: { recovered_leases: recoveredLeases },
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
