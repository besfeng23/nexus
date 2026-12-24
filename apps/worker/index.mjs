#!/usr/bin/env node
import { createHash } from "node:crypto";

const WORKER_ID_RE = /^[a-zA-Z0-9._:-]{3,80}$/;
const DEFAULT_BASE_URL = "https://nexus.sincera.chat";
const DEFAULT_WORKER_ID = "nexus-worker-01";
const DEFAULT_ORG_ID = "mbanatao";
const DEFAULT_INTERVAL_MS = 20_000;
const DEFAULT_LEASE_SECONDS = 300;
const REQUEST_TIMEOUT_MS = 15_000;

function parseArgs(argv) {
  const opts = {
    baseUrl: (process.env.NEXUS_BASE_URL || DEFAULT_BASE_URL).trim(),
    workerId: (process.env.NEXUS_WORKER_ID || DEFAULT_WORKER_ID).trim(),
    orgId: (process.env.NEXUS_ORG_ID || DEFAULT_ORG_ID).trim(),
    intervalMs: Number.parseInt(process.env.NEXUS_POLL_INTERVAL_MS || String(DEFAULT_INTERVAL_MS), 10),
    leaseSeconds: Number.parseInt(process.env.NEXUS_LEASE_SECONDS || String(DEFAULT_LEASE_SECONDS), 10),
    once: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--once") opts.once = true;
    else if (arg === "--base-url" && argv[i + 1]) opts.baseUrl = argv[++i];
    else if (arg === "--worker-id" && argv[i + 1]) opts.workerId = argv[++i];
    else if (arg === "--org-id" && argv[i + 1]) opts.orgId = argv[++i];
    else if (arg === "--interval-ms" && argv[i + 1]) opts.intervalMs = Number.parseInt(argv[++i], 10);
    else if (arg === "--lease-seconds" && argv[i + 1]) opts.leaseSeconds = Number.parseInt(argv[++i], 10);
  }

  const parsedUrl = new URL(opts.baseUrl);
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error("invalid_base_url_protocol");
  }
  opts.baseUrl = parsedUrl.toString().replace(/\/+$/, "");

  if (!WORKER_ID_RE.test(opts.workerId)) {
    throw new Error("invalid_worker_id");
  }

  opts.intervalMs = Math.max(
    5_000,
    Math.min(300_000, Number.isFinite(opts.intervalMs) ? opts.intervalMs : DEFAULT_INTERVAL_MS)
  );
  opts.leaseSeconds = Math.max(
    30,
    Math.min(3600, Number.isFinite(opts.leaseSeconds) ? opts.leaseSeconds : DEFAULT_LEASE_SECONDS)
  );

  return opts;
}

function buildHeaders(workerToken) {
  const headers = {
    Accept: "application/json",
    "Content-Type": "application/json",
    Authorization: `Bearer ${workerToken}`,
  };
  const bypass = (process.env.VERCEL_AUTOMATION_BYPASS_SECRET || "").trim();
  if (bypass) {
    headers["x-vercel-protection-bypass"] = bypass;
  }
  return headers;
}

async function postJson(url, workerToken, body) {
  const res = await fetch(url, {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: buildHeaders(workerToken),
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, ok: res.status >= 200 && res.status < 300, json, text };
}

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

function runSafeBuiltInStep(claimData) {
  const planBody =
    claimData.plan_body && typeof claimData.plan_body === "object" ? claimData.plan_body : {};

  if (planBody.action === "dry_run_brand_guardrail_check") {
    const sample = String(planBody.sample_copy || "");
    const lower = sample.toLowerCase();
    const violations = [];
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
    stepKey: "worker_verified_readback",
    capabilityId: "nexus.worker.execute_step",
    passed: true,
    output: {
      handled_by: "nexus-worker-v12",
      plan_action: typeof planBody.action === "string" ? planBody.action : "default",
      note: "Executed safely and handed back for owner verification.",
    },
  };
}

const AI_REQUEST_TIMEOUT_MS = 120_000;
const AI_TIERS = new Set(["fast", "balanced", "heavy"]);

// Phase 3: detect AI steps in the approved plan. Returns null for non-AI plans so the
// existing built-in dry-run steps run unchanged.
function extractAiSteps(claimData) {
  const planBody =
    claimData.plan_body && typeof claimData.plan_body === "object" ? claimData.plan_body : {};
  const normalize = (raw, idx) => {
    if (!raw || typeof raw !== "object") return null;
    const tier = typeof raw.tier === "string" ? raw.tier.trim().toLowerCase() : "";
    const isAi = raw.type === "ai_completion" || AI_TIERS.has(tier);
    if (!isAi) return null;
    const prompt =
      typeof raw.prompt === "string"
        ? raw.prompt
        : typeof raw.user_prompt === "string"
          ? raw.user_prompt
          : "";
    return {
      stepIndex: Number.isInteger(raw.step_index) && raw.step_index >= 0 ? raw.step_index : idx,
      stepKey: typeof raw.step_key === "string" && raw.step_key.trim() ? raw.step_key.trim() : "ai_step_" + idx,
      tier: AI_TIERS.has(tier) ? tier : "balanced",
      prompt,
      systemPrompt: typeof raw.system_prompt === "string" ? raw.system_prompt : null,
      maxOutputTokens: Number.isFinite(Number(raw.max_output_tokens)) ? Number(raw.max_output_tokens) : 1024,
    };
  };

  if (Array.isArray(planBody.steps)) {
    const steps = planBody.steps.map((s, i) => normalize(s, i)).filter(Boolean);
    return steps.length > 0 ? steps : null;
  }
  const single = normalize(planBody, 0);
  return single ? [single] : null;
}

async function postAiStep(url, workerToken, body) {
  const res = await fetch(url, {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(AI_REQUEST_TIMEOUT_MS),
    headers: buildHeaders(workerToken),
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, ok: res.status >= 200 && res.status < 300, json, text };
}

async function runAiSteps(opts, workerToken, workflowId, aiSteps) {
  for (const ai of aiSteps) {
    if (!ai.prompt.trim()) {
      await postJson(opts.baseUrl + "/api/worker/complete", workerToken, {
        workflowId,
        workerId: opts.workerId,
        targetState: "Failed",
        errorCode: "ai_prompt_missing",
        errorMessage: "AI step " + ai.stepIndex + " has no prompt.",
      });
      return { ok: false, stopped: "ai_prompt_missing" };
    }

    await postJson(opts.baseUrl + "/api/worker/events", workerToken, {
      workflowId,
      workerId: opts.workerId,
      stepIndex: ai.stepIndex,
      stepKey: ai.stepKey,
      capabilityId: "nexus.ai.completion",
      state: "Running",
      providerModelUsed: null,
      costUsd: 0,
      inputPayload: { tier: ai.tier },
      outputPayload: null,
      artifactKind: null,
      artifactSha256: null,
    });

    const aiRes = await postAiStep(opts.baseUrl + "/api/worker/ai", workerToken, {
      workflowId,
      workerId: opts.workerId,
      stepIndex: ai.stepIndex,
      stepKey: ai.stepKey,
      tier: ai.tier,
      prompt: ai.prompt,
      systemPrompt: ai.systemPrompt,
      maxOutputTokens: ai.maxOutputTokens,
    });
    const j = aiRes.json ?? {};

    if (j.budget_paused === true || j.outcome === "budget_paused") {
      // Workflow already paused by the budget RPC; do not call complete (lease released).
      process.stdout.write(
        JSON.stringify({ event: "budget_paused", workflow_id: workflowId, step_index: ai.stepIndex, reason: j.reason ?? null }) + "\n"
      );
      return { ok: true, stopped: "budget_paused" };
    }

    if (j.outcome === "retry_cap_exceeded") {
      await postJson(opts.baseUrl + "/api/worker/complete", workerToken, {
        workflowId,
        workerId: opts.workerId,
        targetState: "Failed",
        errorCode: "retry_cap_exceeded",
        errorMessage: "AI step " + ai.stepIndex + " stopped at max_step_retries.",
      });
      process.stdout.write(
        JSON.stringify({ event: "retry_cap_exceeded", workflow_id: workflowId, step_index: ai.stepIndex }) + "\n"
      );
      return { ok: true, stopped: "retry_cap_exceeded" };
    }

    if (!aiRes.ok || j.outcome !== "ok") {
      const reason =
        typeof j.reason === "string" ? j.reason : typeof j.outcome === "string" ? j.outcome : "HTTP " + aiRes.status;
      await postJson(opts.baseUrl + "/api/worker/complete", workerToken, {
        workflowId,
        workerId: opts.workerId,
        targetState: "Failed",
        errorCode: "ai_step_failed",
        errorMessage: ("AI step " + ai.stepIndex + " failed: " + reason).slice(0, 500),
      });
      return { ok: false, stopped: "ai_step_failed" };
    }

    const output = {
      provider: j.provider ?? null,
      model: j.model ?? null,
      attempts: j.attempts ?? null,
      input_tokens: j.input_tokens ?? null,
      output_tokens: j.output_tokens ?? null,
      estimated: j.estimated === true,
      text: typeof j.text === "string" ? j.text : "",
    };
    const proofSha = sha256Hex(JSON.stringify({ workflowId, stepKey: ai.stepKey, output }));
    const evFinish = await postJson(opts.baseUrl + "/api/worker/events", workerToken, {
      workflowId,
      workerId: opts.workerId,
      stepIndex: ai.stepIndex,
      stepKey: ai.stepKey,
      capabilityId: "nexus.ai.completion",
      state: "Completed",
      providerModelUsed: j.provider && j.model ? j.provider + ":" + j.model : null,
      costUsd: Number.isFinite(Number(j.cost_usd)) ? Number(j.cost_usd) : 0,
      inputPayload: { tier: ai.tier },
      outputPayload: output,
      artifactKind: "verification_bundle",
      artifactSha256: proofSha,
    });
    if (!evFinish.ok) {
      await postJson(opts.baseUrl + "/api/worker/complete", workerToken, {
        workflowId,
        workerId: opts.workerId,
        targetState: "Failed",
        errorCode: "step_finish_failed",
        errorMessage: "HTTP " + evFinish.status + " recording AI step completion",
      });
      return { ok: false, stopped: "step_finish_failed" };
    }
  }

  const done = await postJson(opts.baseUrl + "/api/worker/complete", workerToken, {
    workflowId,
    workerId: opts.workerId,
    targetState: "Verifying",
    errorCode: null,
    errorMessage: null,
  });
  process.stdout.write(
    JSON.stringify({ event: "ai_workflow_processed", workflow_id: workflowId, steps: aiSteps.length, complete_ok: done.ok }) + "\n"
  );
  return { ok: done.ok, stopped: null };
}

async function runOneCycle(opts, workerToken) {
  const hb = await postJson(`${opts.baseUrl}/api/worker/heartbeat`, workerToken, {
    workerId: opts.workerId,
    orgId: opts.orgId,
    status: "idle",
    recoverLeases: true,
    metadata: { mode: opts.once ? "once" : "loop", node: process.version },
  });

  if (!hb.ok || !hb.json?.ok) {
    process.stderr.write(`heartbeat_failed:status=${hb.status}\n`);
    return { hadWork: false, ok: false };
  }

  const recoveredCount = Array.isArray(hb.json.recovered_leases)
    ? hb.json.recovered_leases.length
    : 0;
  if (recoveredCount > 0) {
    process.stdout.write(`${JSON.stringify({ event: "leases_recovered", count: recoveredCount })}\n`);
  }

  if (hb.json.heartbeat?.worker_pickup_paused === true) {
    process.stdout.write(`${JSON.stringify({ event: "pickup_paused", worker_id: opts.workerId })}\n`);
    return { hadWork: false, ok: true };
  }

  const claim = await postJson(`${opts.baseUrl}/api/worker/claim`, workerToken, {
    workerId: opts.workerId,
    orgId: opts.orgId,
    leaseSeconds: opts.leaseSeconds,
  });

  if (!claim.ok || !claim.json?.ok) {
    process.stderr.write(`claim_failed:status=${claim.status}\n`);
    return { hadWork: false, ok: false };
  }

  const data = claim.json;
  const workflowId = data.workflow_id ?? data.workflowId ?? data.id ?? data.workflow?.id ?? null;
  if (!workflowId) {
    process.stdout.write(`${JSON.stringify({ event: "idle_no_work", worker_id: opts.workerId })}\n`);
    return { hadWork: false, ok: true };
  }

  await postJson(`${opts.baseUrl}/api/worker/heartbeat`, workerToken, {
    workerId: opts.workerId,
    orgId: opts.orgId,
    status: "busy",
    activeWorkflowId: workflowId,
  });

  let finalStatus = "idle";
  let finalError = null;
  let cycleOk = false;

  try {
    const aiSteps = extractAiSteps(data);
    if (aiSteps) {
      const aiResult = await runAiSteps(opts, workerToken, workflowId, aiSteps);
      cycleOk = aiResult.ok;
      if (!aiResult.ok) {
        finalStatus = "error";
        finalError = aiResult.stopped;
      }
      return { hadWork: true, ok: cycleOk };
    }

    const step = runSafeBuiltInStep(data);
    const inputPayload = { workflow_id: workflowId, worker_id: opts.workerId };
    const proofSha = sha256Hex(
      JSON.stringify({ workflowId, stepKey: step.stepKey, output: step.output })
    );

    const evStart = await postJson(`${opts.baseUrl}/api/worker/events`, workerToken, {
      workflowId,
      workerId: opts.workerId,
      stepIndex: 0,
      stepKey: step.stepKey,
      capabilityId: step.capabilityId,
      state: "Running",
      providerModelUsed: null,
      costUsd: 0,
      inputPayload,
      outputPayload: null,
      artifactKind: null,
      artifactSha256: null,
    });

    if (!evStart.ok) {
      finalStatus = "error";
      finalError = `step_start_failed:HTTP ${evStart.status}`;
      await postJson(`${opts.baseUrl}/api/worker/complete`, workerToken, {
        workflowId,
        workerId: opts.workerId,
        targetState: "Failed",
        errorCode: "step_start_failed",
        errorMessage: `HTTP ${evStart.status} recording Running state`,
      });
      return { hadWork: true, ok: false };
    }

    const stepState = step.passed ? "Completed" : "Failed";
    const evFinish = await postJson(`${opts.baseUrl}/api/worker/events`, workerToken, {
      workflowId,
      workerId: opts.workerId,
      stepIndex: 0,
      stepKey: step.stepKey,
      capabilityId: step.capabilityId,
      state: stepState,
      providerModelUsed: null,
      costUsd: 0,
      inputPayload,
      outputPayload: step.output,
      artifactKind: "verification_bundle",
      artifactSha256: proofSha,
    });

    if (!evFinish.ok) {
      finalStatus = "error";
      finalError = `step_finish_failed:HTTP ${evFinish.status}`;
      await postJson(`${opts.baseUrl}/api/worker/complete`, workerToken, {
        workflowId,
        workerId: opts.workerId,
        targetState: "Failed",
        errorCode: "step_finish_failed",
        errorMessage: `HTTP ${evFinish.status} recording ${stepState} state`,
      });
      return { hadWork: true, ok: false };
    }

    const targetState = step.passed ? "Verifying" : "Failed";
    const done = await postJson(`${opts.baseUrl}/api/worker/complete`, workerToken, {
      workflowId,
      workerId: opts.workerId,
      targetState,
      errorCode: step.passed ? null : "guardrail_violation",
      errorMessage: step.passed ? null : "Built-in check reported violations.",
    });

    cycleOk = done.ok;
    if (!done.ok) {
      finalStatus = "error";
      finalError = `complete_failed:HTTP ${done.status}`;
    }

    process.stdout.write(
      `${JSON.stringify({
        event: "workflow_processed",
        workflow_id: workflowId,
        target_state: targetState,
        complete_ok: done.ok,
        artifact_sha256: proofSha,
      })}\n`
    );

    return { hadWork: true, ok: cycleOk };
  } catch (err) {
    finalStatus = "error";
    finalError = err instanceof Error ? err.message.slice(0, 500) : "worker_step_exception";
    try {
      await postJson(`${opts.baseUrl}/api/worker/complete`, workerToken, {
        workflowId,
        workerId: opts.workerId,
        targetState: "Failed",
        errorCode: "worker_step_exception",
        errorMessage: finalError,
      });
    } catch {
      // Best effort; lease recovery will reclaim if this fails.
    }
    process.stderr.write(`workflow_exception:${finalError}\n`);
    return { hadWork: true, ok: false };
  } finally {
    try {
      await postJson(`${opts.baseUrl}/api/worker/heartbeat`, workerToken, {
        workerId: opts.workerId,
        orgId: opts.orgId,
        status: finalStatus,
        activeWorkflowId: null,
        lastError: finalError,
      });
    } catch {
      process.stderr.write("heartbeat_reset_failed\n");
    }
  }
}

async function main() {
  const workerToken = (process.env.NEXUS_WORKER_TOKEN || "").trim();
  if (!workerToken) {
    process.stderr.write("missing_required_env:NEXUS_WORKER_TOKEN\n");
    process.exitCode = 2;
    return;
  }

  const opts = parseArgs(process.argv.slice(2));
  let stopping = false;
  process.on("SIGINT", () => {
    stopping = true;
  });
  process.on("SIGTERM", () => {
    stopping = true;
  });

  if (opts.once) {
    const res = await runOneCycle(opts, workerToken);
    process.exitCode = res.ok ? 0 : 1;
    return;
  }

  while (!stopping) {
    try {
      await runOneCycle(opts, workerToken);
    } catch (err) {
      const name = err instanceof Error ? err.name : "worker_cycle_error";
      process.stderr.write(`cycle_exception:${name}\n`);
    }
    if (!stopping) {
      await new Promise((resolve) => setTimeout(resolve, opts.intervalMs));
    }
  }
}

await main();
