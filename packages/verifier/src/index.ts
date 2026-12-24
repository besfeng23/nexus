import { createHash } from "node:crypto";
import type { EvidenceArtifact } from "../../contracts/src/index.js";

export function sha256Hex(payload: string | object): string {
  const serialized = typeof payload === "string" ? payload : JSON.stringify(payload);
  return createHash("sha256").update(serialized, "utf8").digest("hex");
}

export function buildVerificationBundle(
  verifiedBy: string,
  payload: Record<string, unknown>
): EvidenceArtifact {
  return {
    artifact_kind: "verification_bundle",
    content_sha256: sha256Hex(payload),
    verified_by: verifiedBy,
    metadata: payload,
  };
}
