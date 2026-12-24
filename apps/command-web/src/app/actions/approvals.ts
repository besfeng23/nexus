"use server";

import { revalidatePath } from "next/cache";
import { decideExecutionPlan, type DecisionResult } from "@/lib/nexus-db";
import { getOwnerSessionFromRequest } from "@/lib/owner-auth";

export async function submitApprovalDecision(
  _prevState: DecisionResult | null,
  formData: FormData
): Promise<DecisionResult> {
  // Fail-closed: re-verify real caller identity & MFA AMR on every server action invocation.
  // Never accepts approver identity or MFA status from formData.
  const auth = await getOwnerSessionFromRequest();
  if (!auth.ok) {
    return {
      ok: false,
      message: `Unauthorized (${auth.status}): ${auth.message}`,
    };
  }

  const planId = String(formData.get("planId") ?? "").trim();
  const expectedPlanHash = String(formData.get("expectedPlanHash") ?? "").trim();
  const rawDecision = String(formData.get("decision") ?? "").trim();
  const note = String(formData.get("note") ?? "").trim();

  if (!planId || !expectedPlanHash) {
    return { ok: false, message: "Missing planId or expectedPlanHash." };
  }
  if (rawDecision !== "approved" && rawDecision !== "rejected") {
    return { ok: false, message: "Invalid decision value." };
  }

  const result = await decideExecutionPlan({
    planId,
    expectedPlanHash,
    decision: rawDecision,
    owner: auth.session,
    note: note || undefined,
  });

  if (result.ok) {
    revalidatePath("/");
  }
  return result;
}
