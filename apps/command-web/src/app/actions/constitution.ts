"use server";

import { revalidatePath } from "next/cache";
import { sha256Hex } from "@/lib/canonical-hash";
import {
  activateConstitutionVersion,
  type ConstitutionActionResult,
} from "@/lib/nexus-db";
import { getOwnerSessionFromRequest } from "@/lib/owner-auth";

const LOCKED_INVARIANTS = [
  "fail_closed_on_pdp_unavailable",
  "forbid_self_approval",
  "forbid_raw_secrets_in_prompts",
  "forbid_aws_connectors",
  "require_plan_hash_binding",
] as const;

export async function submitConstitutionVersion(
  _prevState: ConstitutionActionResult | null,
  formData: FormData
): Promise<ConstitutionActionResult> {
  const auth = await getOwnerSessionFromRequest();
  if (!auth.ok) {
    return {
      ok: false,
      message: `Unauthorized (${auth.status}): ${auth.message}`,
    };
  }

  if (!auth.session.mfaVerified) {
    return {
      ok: false,
      message:
        "AAL2 TOTP verification required before activating a new Constitution version.",
    };
  }

  const orgId = String(formData.get("orgId") ?? "mbanatao").trim() || "mbanatao";
  const version = String(formData.get("version") ?? "").trim();
  const parentVersionId = String(formData.get("parentVersionId") ?? "").trim();
  const contentYaml = String(formData.get("contentYaml") ?? "").replace(/\r\n/g, "\n").trim();

  if (!version || !/^\d+\.\d+\.\d+$/.test(version)) {
    return {
      ok: false,
      message: "Version must follow semantic format (for example, 1.0.1 or 1.1.0).",
    };
  }

  if (!contentYaml) {
    return { ok: false, message: "Constitution YAML cannot be empty." };
  }

  const missing = LOCKED_INVARIANTS.filter((inv) => !contentYaml.includes(inv));
  if (missing.length > 0) {
    return {
      ok: false,
      message: `Locked safety invariants cannot be removed: ${missing.join(", ")}.`,
    };
  }

  const depthMatch = contentYaml.match(/max_delegation_depth:\s*(\d+)/);
  const maxDelegationDepth = depthMatch ? Number(depthMatch[1]) : 2;
  const contentSha256 = await sha256Hex(contentYaml);

  const compiledJson = {
    version,
    invariants: [...LOCKED_INVARIANTS],
    max_delegation_depth: maxDelegationDepth,
    raw_sha256: contentSha256,
  };

  const result = await activateConstitutionVersion({
    orgId,
    version,
    contentYaml,
    compiledJson,
    contentSha256,
    parentVersionId: parentVersionId || null,
    owner: auth.session,
  });

  if (result.ok) {
    revalidatePath("/");
  }
  return result;
}
