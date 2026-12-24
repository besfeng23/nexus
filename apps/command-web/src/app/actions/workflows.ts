"use server";

import { revalidatePath } from "next/cache";
import { computePlanHash } from "@/lib/canonical-hash";
import {
  createWorkflowWithPlan,
  ownerTransitionWorkflow,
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
