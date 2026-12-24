import { NextResponse } from "next/server";
import { getNexusRpcConfig, validateWorkerId, verifyWorkerBearer } from "@/lib/worker-auth";
import { routeAiCall, TIERS, type ReservationResult } from "@/lib/ai-router.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

const NO_STORE = { "Cache-Control": "no-store, max-age=0" };
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PROVIDER_TIMEOUT_MS = 30_000;

/**
 * POST /api/worker/ai — Phase 3 server-side AI step execution.
 * Protected by NEXUS_WORKER_TOKEN. Provider API keys are read only here on the server
 * (GEMINI_API_KEY / OPENAI_API_KEY / ANTHROPIC_API_KEY) and are never returned or logged.
 * Flow per attempt: nexus.reserve_ai_call_budget -> provider fetch -> nexus.settle_ai_call.
 */
async function callRpc(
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
    const text = await res.text();
    const code = text.includes("42501") ? "lease_lost" : `rpc_http_${res.status}`;
    throw new Error(`${name}_failed:${code}`);
  }
  return (await res.json()) as Record<string, unknown>;
}

export async function POST(request: Request) {
  const auth = verifyWorkerBearer(request);
  if (!auth.ok) {
    return NextResponse.json({ ok: false, error: auth.error }, { status: auth.status, headers: NO_STORE });
  }

  const db = getNexusRpcConfig();
  if (!db) {
    return NextResponse.json(
      { ok: false, error: "Nexus database environment variables are not set." },
      { status: 503, headers: NO_STORE }
    );
  }

  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await request.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("bad");
    body = parsed as Record<string, unknown>;
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid JSON body." }, { status: 400, headers: NO_STORE });
  }

  const workerId = validateWorkerId(body.workerId);
  const workflowId = typeof body.workflowId === "string" ? body.workflowId.trim() : "";
  const stepIndex = Number(body.stepIndex ?? 0);
  const tier = typeof body.tier === "string" ? body.tier.trim().toLowerCase() : "balanced";
  const prompt = typeof body.prompt === "string" ? body.prompt : "";
  const systemPrompt = typeof body.systemPrompt === "string" ? body.systemPrompt : null;
  const stepKey = typeof body.stepKey === "string" ? body.stepKey.trim().slice(0, 120) : null;
  const maxOutputTokens = Number(body.maxOutputTokens ?? 1024);

  if (
    !workerId ||
    !UUID_RE.test(workflowId) ||
    !Number.isInteger(stepIndex) ||
    stepIndex < 0 ||
    !(TIERS as string[]).includes(tier) ||
    prompt.trim() === "" ||
    prompt.length > 100_000
  ) {
    return NextResponse.json(
      { ok: false, error: "Missing or invalid workerId, workflowId, stepIndex, tier (fast/balanced/heavy), or prompt." },
      { status: 400, headers: NO_STORE }
    );
  }

  let routingChains: unknown = null;
  try {
    const overview = await callRpc(db, "get_spend_routing_overview", { p_org_id: "mbanatao" });
    const controls = overview?.controls as Record<string, unknown> | undefined;
    routingChains = controls?.routing_chains ?? null;
  } catch {
    routingChains = null; // safe code defaults inside the router
  }

  try {
    const result = await routeAiCall({
      tier,
      systemPrompt,
      userPrompt: prompt,
      maxOutputTokens,
      timeoutMs: PROVIDER_TIMEOUT_MS,
      routingChains,
      reserveBudget: async () => {
        const r = (await callRpc(db, "reserve_ai_call_budget", {
          p_workflow_id: workflowId,
          p_worker_id: workerId,
          p_step_index: stepIndex,
          p_tier: tier,
          p_estimated_cost: 0,
        })) as ReservationResult;
        if (r && r.routing_chains) routingChains = r.routing_chains;
        return r;
      },
      settleCall: async (rec) => {
        return (await callRpc(db, "settle_ai_call", {
          p_workflow_id: workflowId,
          p_worker_id: workerId,
          p_step_index: stepIndex,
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
          p_step_key: stepKey,
          p_detail: {},
        })) as { budget_paused?: boolean; reason?: string | null };
      },
    });

    const httpStatus =
      result.outcome === "ok"
        ? 200
        : result.outcome === "budget_paused"
          ? 200
          : result.reason === "lease_lost"
            ? 409
            : 200;

    return NextResponse.json(
      {
        ok: result.outcome === "ok",
        outcome: result.outcome,
        reason: result.reason,
        budget_paused: result.outcome === "budget_paused",
        retry_cap_exceeded: result.outcome === "retry_cap_exceeded",
        provider: result.provider,
        model: result.model,
        attempts: result.attempts,
        input_tokens: result.inputTokens,
        output_tokens: result.outputTokens,
        estimated: result.estimated,
        cost_usd: result.costUsd,
        text: result.text,
        trail: result.trail,
      },
      { status: httpStatus, headers: NO_STORE }
    );
  } catch (err) {
    const rpcFailure = err instanceof Error ? err.message.slice(0, 200) : "ai_route_failed";
    const status = rpcFailure.includes("lease_lost") ? 409 : 502;
    return NextResponse.json({ ok: false, error: rpcFailure }, { status, headers: NO_STORE });
  }
}
