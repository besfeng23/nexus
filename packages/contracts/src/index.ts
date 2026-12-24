import { z } from "zod";

export const WorkflowStateSchema = z.enum([
  "Draft",
  "Planning",
  "AwaitingApproval",
  "Authorized",
  "Running",
  "Paused",
  "Blocked",
  "Failed",
  "Cancelled",
  "Verifying",
  "Completed",
  "Escalated",
]);
export type WorkflowState = z.infer<typeof WorkflowStateSchema>;

export const SensitivityTierSchema = z.enum([
  "public",
  "internal",
  "confidential",
  "restricted",
]);
export type SensitivityTier = z.infer<typeof SensitivityTierSchema>;

export const PrecedenceLayerSchema = z.enum([
  "provider_platform",
  "global_mandatory",
  "global_default",
  "project_overlay",
  "agent_contract",
  "approved_plan_hash",
]);
export type PrecedenceLayer = z.infer<typeof PrecedenceLayerSchema>;

export const PolicyEffectSchema = z.enum([
  "allow",
  "deny",
  "require_approval",
  "require_mfa",
]);
export type PolicyEffect = z.infer<typeof PolicyEffectSchema>;

export const ProviderKeySchema = z.enum([
  "google_gemini",
  "openai",
  "anthropic",
]);
export type ProviderKey = z.infer<typeof ProviderKeySchema>;

export const CapabilityTokenClaimsSchema = z.object({
  org_id: z.string().min(1),
  project_id: z.string().uuid(),
  agent_id: z.string().min(1),
  capability_id: z.string().min(1),
  resource_pattern: z.string().min(1),
  approval_id: z.string().uuid(),
  plan_hash: z.string().min(16),
  policy_version: z.string().min(1),
  jti: z.string().uuid(),
  iat: z.number().int().positive(),
  exp: z.number().int().positive(),
}).refine((c) => c.exp - c.iat >= 60 && c.exp - c.iat <= 300, {
  message: "Capability token TTL must be between 60 and 300 seconds",
});
export type CapabilityTokenClaims = z.infer<typeof CapabilityTokenClaimsSchema>;

export const PolicyRuleSchema = z.object({
  rule_key: z.string().min(1),
  precedence_layer: PrecedenceLayerSchema,
  effect: PolicyEffectSchema,
  capability_pattern: z.string().min(1),
  resource_pattern: z.string().default("*"),
  rationale: z.string().min(1),
});
export type PolicyRule = z.infer<typeof PolicyRuleSchema>;

export const EvidenceArtifactSchema = z.object({
  artifact_kind: z.enum([
    "ci_run",
    "commit_sha",
    "pr_link",
    "migration_status",
    "readback",
    "verification_bundle",
  ]),
  content_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  verified_by: z.string().min(1),
  metadata: z.record(z.unknown()).default({}),
});
export type EvidenceArtifact = z.infer<typeof EvidenceArtifactSchema>;
