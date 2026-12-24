"use server";

import { revalidatePath } from "next/cache";
import { computePlanHash } from "@/lib/canonical-hash";
import {
  createWorkflowWithPlan,
  ownerTransitionWorkflow,
  reviseExecutionPlan,
  setWorkerPickupPaused,
  type WorkflowOrderResult,
} from "@/lib/nexus-db";
import { getOwnerSessionFromRequest } from "@/lib/owner-auth";

const ALLOWED_RISK_TIERS = new Set(["low", "medium", "high", "critical"]);
const ALLOWED_OWNER_TARGETS = new Set(["Paused", "Cancelled", "Authorized"]);

export async function submitNewWorkflowOrder(
  _prevState: WorkflowOrderResult | null,
  formData: FormData
): Promise<WorkflowOrderResult> {
  const auth = await getOwnerSessionFromRequest();
  if (!auth.ok) {
    return {
      ok: false,
      message: `Unauthorized (${auth.status}): ${auth.message}`,
    };
  }

  const orgId = String(formData.get("orgId") ?? "mbanatao").trim() || "mbanatao";
  const projectId = String(formData.get("projectId") ?? "").trim();
  const title = String(formData.get("title") ?? "").trim();
  const idempotencyKeyInput = String(formData.get("idempotencyKey") ?? "").trim();
  const riskTierRaw = String(formData.get("riskTier") ?? "low").trim().toLowerCase();
  const requiresMfaFlag = String(formData.get("requiresMfa") ?? "") === "on";
  const summary = String(formData.get("summary") ?? "").trim();
  const externalWrites = String(formData.get("externalWrites") ?? "") === "on";

  if (!projectId || !title || !summary) {
    return {
      ok: false,
      message: "Project, title, and execution plan summary are required.",
    };
  }

  if (!ALLOWED_RISK_TIERS.has(riskTierRaw)) {
    return { ok: false, message: "Invalid risk tier." };
  }

  const riskTier = riskTierRaw as "low" | "medium" | "high" | "critical";
  const effectiveMfa =
    requiresMfaFlag || riskTier === "high" || riskTier === "critical";

  if (effectiveMfa && !auth.session.mfaVerified) {
    return {
      ok: false,
      message:
        "AAL2 TOTP verification is required to queue high/critical or MFA-flagged plans.",
    };
  }

  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 36);
  const idempotencyKey =
    idempotencyKeyInput || `order-${slug || "plan"}-${Date.now()}`;

  const planBody: Record<string, unknown> = {
    action: "owner_draft_order",
    estimated_cost_usd: 0,
    external_writes: externalWrites,
    mode: externalWrites ? "write_gated" : "read_only_dry_run",
    summary,
    title,
  };

  const planHash = await computePlanHash(planBody);

  const result = await createWorkflowWithPlan({
    orgId,
    projectId,
    title,
    idempotencyKey,
    planBody,
    planHash,
    riskTier,
    requiresMfa: effectiveMfa,
    owner: auth.session,
  });

  if (result.ok) {
    revalidatePath("/");
  }
  return result;
}

export async function transitionWorkflowAction(
  _prevState: WorkflowOrderResult | null,
  formData: FormData
): Promise<WorkflowOrderResult> {
  const auth = await getOwnerSessionFromRequest();
  if (!auth.ok) {
    return {
      ok: false,
      message: `Unauthorized (${auth.status}): ${auth.message}`,
    };
  }

  const workflowId = String(formData.get("workflowId") ?? "").trim();
  const targetStateRaw = String(formData.get("targetState") ?? "").trim();

  if (!workflowId || !ALLOWED_OWNER_TARGETS.has(targetStateRaw)) {
    return {
      ok: false,
      message: "Invalid workflowId or targetState (Paused/Cancelled/Authorized).",
    };
  }

  const result = await ownerTransitionWorkflow({
    workflowId,
    targetState: targetStateRaw as "Paused" | "Cancelled" | "Authorized",
    owner: auth.session,
  });

  if (result.ok) {
    revalidatePath("/");
  }
  return result;
}

export interface ReviseWorkflowPlanActionState {
  ok: boolean;
  message?: string;
  error?: string;
}

const STRICT_AMR = new Set(["totp", "webauthn", "mfa/totp"]);

export async function reviseWorkflowPlanAction(
  _prevState: ReviseWorkflowPlanActionState,
  formData: FormData
): Promise<ReviseWorkflowPlanActionState> {
  const auth = await getOwnerSessionFromRequest();
  if (!auth.ok) {
    return { ok: false, error: auth.message || "unauthorized" };
  }

  const workflowId = String(formData.get("workflow_id") ?? "").trim();
  const policyVersion = String(formData.get("policy_version") ?? "").trim();
  const reason = String(formData.get("reason") ?? "").trim();
  const rawRiskTier = String(formData.get("risk_tier") ?? "").trim().toLowerCase();
  const requiresMfa =
    formData.get("requires_mfa") === "true" || formData.get("requires_mfa") === "on";
  const rawPlanBody = String(formData.get("plan_body_json") ?? "{}").trim();

  if (!workflowId) {
    return { ok: false, error: "workflow_id_required" };
  }

  let planBody: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(rawPlanBody || "{}");
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "plan_body_must_be_object" };
    }
    planBody = parsed as Record<string, unknown>;
  } catch {
    return { ok: false, error: "invalid_plan_body_json" };
  }

  const riskTier = ALLOWED_RISK_TIERS.has(rawRiskTier)
    ? (rawRiskTier as "low" | "medium" | "high" | "critical")
    : undefined;

  const amrList = (auth.session.mfaAmr ?? []).map((m) => m.toLowerCase().trim());
  const hasStrictAmr = amrList.some((m) => STRICT_AMR.has(m));
  if (
    (riskTier === "high" || riskTier === "critical" || requiresMfa) &&
    (!auth.session.mfaVerified || !hasStrictAmr)
  ) {
    return { ok: false, error: "aal2_amr_required" };
  }

  const planHash = await computePlanHash(planBody);
  const actor = auth.session.email || auth.session.userId;

  try {
    const result = await reviseExecutionPlan({
      workflowId,
      actorUserId: actor,
      planBody,
      planHash,
      riskTier,
      requiresMfa,
      policyVersion: policyVersion || undefined,
      mfaVerified: auth.session.mfaVerified,
      mfaAmr: auth.session.mfaAmr,
      reason: reason || undefined,
    });
    revalidatePath("/");
    return {
      ok: true,
      message: `Plan revised to v${result.new_plan_version} (invalidated ${result.invalidated_approvals_count} approval(s)).`,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "revise_plan_failed",
    };
  }
}

export interface ToggleKillSwitchState {
  ok: boolean;
  message?: string;
  error?: string;
}

export async function toggleWorkerKillSwitchAction(
  _prevState: ToggleKillSwitchState,
  formData: FormData
): Promise<ToggleKillSwitchState> {
  const auth = await getOwnerSessionFromRequest();
  if (!auth.ok) {
    return { ok: false, error: auth.message || "unauthorized" };
  }

  const orgId = String(formData.get("org_id") ?? "mbanatao").trim() || "mbanatao";
  const paused = String(formData.get("paused") ?? "true") === "true";
  const reason = String(formData.get("reason") ?? "").trim() || null;
  const actor = auth.session.userId || "owner";

  try {
    const updated = await setWorkerPickupPaused({
      orgId,
      paused,
      actorUserId: actor,
      reason,
    });
    revalidatePath("/");
    return {
      ok: true,
      message: updated.worker_pickup_paused
        ? "Worker pickups paused."
        : "Worker pickups resumed.",
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "kill_switch_update_failed",
    };
  }
}
