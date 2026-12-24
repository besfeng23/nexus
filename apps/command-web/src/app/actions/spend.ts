"use server";

import { revalidatePath } from "next/cache";
import {
  resumeBudgetPausedWorkflow,
  updateSpendRoutingControls,
  type NexusProviderKey,
  type NexusTier,
  type RoutingChainEntry,
} from "@/lib/nexus-db";
import { getOwnerSessionFromRequest } from "@/lib/owner-auth";

export interface SpendActionState {
  ok: boolean;
  message?: string;
  error?: string;
}

const STRICT_AMR = new Set(["totp", "webauthn", "mfa/totp"]);
const PROVIDERS = new Set(["google_gemini", "openai", "anthropic"]);
const TIERS: NexusTier[] = ["fast", "balanced", "heavy"];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function hasStrictMfa(session: { mfaVerified: boolean; mfaAmr: string[] }): boolean {
  const amr = (session.mfaAmr ?? []).map((m) => m.toLowerCase().trim());
  return session.mfaVerified && amr.some((m) => STRICT_AMR.has(m));
}

function cleanRpcError(err: unknown, fallback: string): string {
  const msg = err instanceof Error ? err.message : "";
  const known = [
    "MFA_REQUIRED",
    "BUDGET_STILL_EXCEEDED",
    "NOT_BUDGET_PAUSED",
    "APPROVAL_REQUIRED",
    "INVALID_SPEND_CAP",
    "INVALID_MAX_STEP_RETRIES",
    "INVALID_ROUTING_CHAINS",
  ];
  const hit = known.find((k) => msg.includes(k));
  if (hit === "MFA_REQUIRED") return "AAL2 MFA (TOTP) verification is required for this action.";
  if (hit === "BUDGET_STILL_EXCEEDED") return "Spend is still at or above the cap. Raise the cap first, then resume.";
  if (hit === "NOT_BUDGET_PAUSED") return "This workflow is not paused by a budget cap.";
  if (hit === "APPROVAL_REQUIRED") return "Resume requires an approved plan matching the current plan hash.";
  if (hit) return "Invalid spend or routing values.";
  if (msg.includes("PGRST202") || msg.includes("_failed:404")) {
    return "Phase 3 spend RPCs are not deployed yet. Apply sql/010_phase3_routing_spend_controls.sql first.";
  }
  return fallback;
}

export async function updateSpendRoutingControlsAction(
  _prev: SpendActionState,
  formData: FormData
): Promise<SpendActionState> {
  const auth = await getOwnerSessionFromRequest();
  if (!auth.ok) {
    return { ok: false, error: "Owner sign-in required." };
  }
  if (!hasStrictMfa(auth.session)) {
    return { ok: false, error: "AAL2 MFA (TOTP) verification is required to change spend and routing controls." };
  }

  const orgId = String(formData.get("org_id") ?? "mbanatao").trim() || "mbanatao";
  const maxWorkflow = Number(String(formData.get("max_workflow_spend_usd") ?? "").trim());
  const maxDaily = Number(String(formData.get("max_daily_spend_usd") ?? "").trim());
  const retries = Number(String(formData.get("max_step_retries") ?? "").trim());

  if (!Number.isFinite(maxWorkflow) || maxWorkflow <= 0 || !Number.isFinite(maxDaily) || maxDaily <= 0) {
    return { ok: false, error: "Spend caps must be numbers greater than 0." };
  }
  if (!Number.isInteger(retries) || retries < 1 || retries > 10) {
    return { ok: false, error: "Max step retries must be a whole number from 1 to 10." };
  }

  const chains = {} as Record<NexusTier, RoutingChainEntry[]>;
  for (const tier of TIERS) {
    const order = String(formData.get("order_" + tier) ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (order.length === 0 || order.some((p) => !PROVIDERS.has(p))) {
      return { ok: false, error: "Provider order for " + tier + " must list google_gemini, openai, anthropic." };
    }
    const entries: RoutingChainEntry[] = [];
    for (const provider of order) {
      const model = String(formData.get("model_" + tier + "_" + provider) ?? "").trim();
      if (!/^[A-Za-z0-9._:-]{1,80}$/.test(model)) {
        return { ok: false, error: "Missing or invalid model for " + tier + " / " + provider + "." };
      }
      entries.push({ provider: provider as NexusProviderKey, model });
    }
    chains[tier] = entries;
  }

  try {
    await updateSpendRoutingControls({
      orgId,
      actorUserId: auth.session.email || auth.session.userId,
      maxWorkflowSpendUsd: maxWorkflow,
      maxDailySpendUsd: maxDaily,
      maxStepRetries: retries,
      routingChains: chains,
      owner: auth.session,
    });
    revalidatePath("/");
    return { ok: true, message: "Spend and routing controls updated." };
  } catch (err) {
    return { ok: false, error: cleanRpcError(err, "Could not update spend and routing controls.") };
  }
}

export async function resumeBudgetPausedWorkflowAction(
  _prev: SpendActionState,
  formData: FormData
): Promise<SpendActionState> {
  const auth = await getOwnerSessionFromRequest();
  if (!auth.ok) {
    return { ok: false, error: "Owner sign-in required." };
  }
  if (!hasStrictMfa(auth.session)) {
    return { ok: false, error: "AAL2 MFA (TOTP) verification is required to resume a budget-paused workflow." };
  }
  const workflowId = String(formData.get("workflow_id") ?? "").trim();
  if (!UUID_RE.test(workflowId)) {
    return { ok: false, error: "Invalid workflow id." };
  }
  try {
    await resumeBudgetPausedWorkflow({
      workflowId,
      actorUserId: auth.session.email || auth.session.userId,
      owner: auth.session,
    });
    revalidatePath("/");
    return { ok: true, message: "Workflow resumed to Authorized." };
  } catch (err) {
    return { ok: false, error: cleanRpcError(err, "Could not resume workflow.") };
  }
}
