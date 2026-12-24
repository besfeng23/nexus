import { verifyPlanHash } from "@/lib/canonical-hash";
import type { VerifiedOwnerSession } from "@/lib/owner-auth";

export interface NexusProject {
  id: string;
  org_id: string;
  project_key: string;
  display_name: string;
  sensitivity_tier: string;
  zdr_required: boolean;
  is_pilot: boolean;
  status: string;
}

export interface NexusChief {
  id: string;
  project_id: string;
  chief_key: string;
  display_name: string;
  max_plan_risk: string;
  status: string;
}

export interface NexusProvider {
  id: string;
  provider_key: string;
  display_name: string;
  vault_secret_name: string;
  zdr_supported: boolean;
  circuit_state: string;
  enabled: boolean;
}

export interface NexusModel {
  id: string;
  provider_id: string;
  model_id: string;
  display_name: string;
  context_window_tokens: number;
  input_usd_per_1m: number;
  output_usd_per_1m: number;
  zdr_eligible: boolean;
}

export interface NexusConstitution {
  id: string;
  org_id: string;
  version: string;
  status: string;
  content_yaml: string;
  compiled_json: Record<string, unknown>;
  content_sha256: string;
  parent_version_id: string | null;
  activated_by: string | null;
  activated_at: string | null;
  created_at: string;
}

export interface NexusPolicyRule {
  id: string;
  project_id: string | null;
  rule_key: string;
  precedence_layer: string;
  effect: string;
  capability_pattern: string;
  resource_pattern: string;
  rationale: string;
}

export interface NexusWorkflow {
  id: string;
  org_id: string;
  project_id: string;
  idempotency_key: string;
  title: string;
  state: string;
  requested_by: string;
  constitution_version_id: string | null;
  current_plan_hash: string | null;
  lease_owner: string | null;
  lease_expires_at: string | null;
  attempt_count: number;
  max_attempts: number;
  lease_retry_count?: number;
  max_lease_retries?: number;
  dead_letter_reason?: string | null;
  last_error_code: string | null;
  last_error_message: string | null;
  created_at: string;
  updated_at: string;
}

export interface NexusWorkflowStep {
  id: string;
  workflow_id: string;
  step_index: number;
  step_key: string;
  capability_id: string;
  state: string;
  provider_model_used: string | null;
  cost_usd: number;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
}

export interface NexusEvidenceArtifact {
  id: string;
  workflow_id: string;
  step_id: string | null;
  artifact_kind: string;
  content_sha256: string;
  verified_by: string;
  verified_at: string;
}

export interface NexusExecutionPlan {
  id: string;
  org_id: string;
  project_id: string;
  workflow_id: string;
  plan_version: number;
  plan_body: Record<string, unknown>;
  plan_hash: string;
  risk_tier: string;
  requires_mfa: boolean;
  policy_version: string;
  status: string;
  created_at: string;
}

export interface NexusApproval {
  id: string;
  execution_plan_id: string;
  bound_plan_hash: string;
  decision: string;
  approver_user_id: string;
  mfa_verified: boolean;
  note: string | null;
  decided_at: string;
}

export interface NexusPendingPlanView extends NexusExecutionPlan {
  project_key: string;
  workflow_title: string;
  requested_by: string;
  hash_verified: boolean;
  computed_hash: string;
}

export interface NexusOverview {
  configured: boolean;
  fetchedAt: string;
  error?: string;
  counts: {
    projects: number;
    chiefs: number;
    providers: number;
    models: number;
    constitutions: number;
    policyRules: number;
    pendingApprovals: number;
    workflows: number;
  };
  projects: NexusProject[];
  chiefs: NexusChief[];
  providers: NexusProvider[];
  models: NexusModel[];
  activeConstitution: NexusConstitution | null;
  constitutionVersions: NexusConstitution[];
  policyRules: NexusPolicyRule[];
  workflows: NexusWorkflow[];
  workflowSteps: NexusWorkflowStep[];
  evidenceArtifacts: NexusEvidenceArtifact[];
  pendingPlans: NexusPendingPlanView[];
  recentApprovals: NexusApproval[];
}

function getConfig() {
  const url =
    process.env.NEXUS_SUPABASE_URL?.trim() ||
    process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() ||
    "";
  const key = process.env.NEXUS_SUPABASE_SERVICE_ROLE_KEY?.trim() || "";
  return { url: url.replace(/\/$/, ""), key };
}

async function queryNexus<T>(
  url: string,
  key: string,
  path: string
): Promise<T[]> {
  const res = await fetch(`${url}/rest/v1/${path}`, {
    method: "GET",
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Accept-Profile": "nexus",
      Accept: "application/json",
    },
    cache: "no-store",
  });
  if (!res.ok) {
    throw new Error(`Nexus database read failed (HTTP ${res.status}).`);
  }
  return (await res.json()) as T[];
}

export async function fetchNexusOverview(): Promise<NexusOverview> {
  const fetchedAt = new Date().toISOString();
  const { url, key } = getConfig();

  if (!url || !key) {
    return {
      configured: false,
      fetchedAt,
      error:
        "Missing NEXUS_SUPABASE_URL or NEXUS_SUPABASE_SERVICE_ROLE_KEY in Vercel environment.",
      counts: {
        projects: 0,
        chiefs: 0,
        providers: 0,
        models: 0,
        constitutions: 0,
        policyRules: 0,
        pendingApprovals: 0,
        workflows: 0,
      },
      projects: [],
      chiefs: [],
      providers: [],
      models: [],
      activeConstitution: null,
      constitutionVersions: [],
      policyRules: [],
      workflows: [],
      workflowSteps: [],
      evidenceArtifacts: [],
      pendingPlans: [],
      recentApprovals: [],
    };
  }

  try {
    const [
      projects,
      chiefs,
      providers,
      models,
      constitutionVersions,
      policyRules,
      workflows,
      workflowSteps,
      evidenceArtifacts,
      pendingExecPlans,
      recentApprovals,
    ] = await Promise.all([
      queryNexus<NexusProject>(
        url,
        key,
        "projects?select=id,org_id,project_key,display_name,sensitivity_tier,zdr_required,is_pilot,status&order=project_key.asc"
      ),
      queryNexus<NexusChief>(
        url,
        key,
        "project_chiefs?select=id,project_id,chief_key,display_name,max_plan_risk,status&order=chief_key.asc"
      ),
      queryNexus<NexusProvider>(
        url,
        key,
        "providers?select=id,provider_key,display_name,vault_secret_name,zdr_supported,circuit_state,enabled&order=provider_key.asc"
      ),
      queryNexus<NexusModel>(
        url,
        key,
        "models?select=id,provider_id,model_id,display_name,context_window_tokens,input_usd_per_1m,output_usd_per_1m,zdr_eligible&order=model_id.asc"
      ),
      queryNexus<NexusConstitution>(
        url,
        key,
        "constitution_versions?select=id,org_id,version,status,content_yaml,compiled_json,content_sha256,parent_version_id,activated_by,activated_at,created_at&order=created_at.desc&limit=10"
      ),
      queryNexus<NexusPolicyRule>(
        url,
        key,
        "policy_rules?select=id,project_id,rule_key,precedence_layer,effect,capability_pattern,resource_pattern,rationale&order=rule_key.asc"
      ),
      queryNexus<NexusWorkflow>(
        url,
        key,
        "workflows?select=id,org_id,project_id,idempotency_key,title,state,requested_by,constitution_version_id,current_plan_hash,lease_owner,lease_expires_at,attempt_count,max_attempts,lease_retry_count,max_lease_retries,dead_letter_reason,last_error_code,last_error_message,created_at,updated_at&order=created_at.desc&limit=25"
      ),
      queryNexus<NexusWorkflowStep>(
        url,
        key,
        "workflow_steps?select=id,workflow_id,step_index,step_key,capability_id,state,provider_model_used,cost_usd,started_at,completed_at,created_at&order=step_index.asc&limit=100"
      ),
      queryNexus<NexusEvidenceArtifact>(
        url,
        key,
        "evidence_artifacts?select=id,workflow_id,step_id,artifact_kind,content_sha256,verified_by,verified_at&order=verified_at.desc&limit=100"
      ),
      queryNexus<NexusExecutionPlan>(
        url,
        key,
        "execution_plans?select=id,org_id,project_id,workflow_id,plan_version,plan_body,plan_hash,risk_tier,requires_mfa,policy_version,status,created_at&status=eq.pending&order=created_at.desc"
      ),
      queryNexus<NexusApproval>(
        url,
        key,
        "approvals?select=id,execution_plan_id,bound_plan_hash,decision,approver_user_id,mfa_verified,note,decided_at&order=decided_at.desc&limit=10"
      ),
    ]);

    const projectKeyById = new Map(projects.map((p) => [p.id, p.project_key]));
    const wfById = new Map(workflows.map((w) => [w.id, w]));

    const pendingPlans: NexusPendingPlanView[] = await Promise.all(
      pendingExecPlans.map(async (plan) => {
        const wf = wfById.get(plan.workflow_id);
        const hashCheck = await verifyPlanHash(plan.plan_body, plan.plan_hash);
        return {
          ...plan,
          project_key: projectKeyById.get(plan.project_id) ?? "unknown",
          workflow_title: wf?.title ?? "Untitled workflow",
          requested_by: wf?.requested_by ?? "unknown",
          hash_verified: hashCheck.valid,
          computed_hash: hashCheck.computedHash,
        };
      })
    );

    const activeConstitution =
      constitutionVersions.find((c) => c.status === "active") ?? null;

    return {
      configured: true,
      fetchedAt,
      counts: {
        projects: projects.length,
        chiefs: chiefs.length,
        providers: providers.length,
        models: models.length,
        constitutions: constitutionVersions.length,
        policyRules: policyRules.length,
        pendingApprovals: pendingPlans.length,
        workflows: workflows.length,
      },
      projects,
      chiefs,
      providers,
      models,
      activeConstitution,
      constitutionVersions,
      policyRules,
      workflows,
      workflowSteps,
      evidenceArtifacts,
      pendingPlans,
      recentApprovals,
    };
  } catch (err) {
    return {
      configured: true,
      fetchedAt,
      error: err instanceof Error ? err.message : "Failed to query Nexus DB.",
      counts: {
        projects: 0,
        chiefs: 0,
        providers: 0,
        models: 0,
        constitutions: 0,
        policyRules: 0,
        pendingApprovals: 0,
        workflows: 0,
      },
      projects: [],
      chiefs: [],
      providers: [],
      models: [],
      activeConstitution: null,
      constitutionVersions: [],
      policyRules: [],
      workflows: [],
      workflowSteps: [],
      evidenceArtifacts: [],
      pendingPlans: [],
      recentApprovals: [],
    };
  }
}

export interface DecisionInput {
  planId: string;
  expectedPlanHash: string;
  decision: "approved" | "rejected";
  owner: VerifiedOwnerSession;
  note?: string;
}

export interface DecisionResult {
  ok: boolean;
  message: string;
}

export async function decideExecutionPlan(
  input: DecisionInput
): Promise<DecisionResult> {
  const { url, key } = getConfig();
  if (!url || !key) {
    return {
      ok: false,
      message: "Missing NEXUS_SUPABASE_URL or NEXUS_SUPABASE_SERVICE_ROLE_KEY.",
    };
  }

  let plan: NexusExecutionPlan | undefined;
  try {
    const plans = await queryNexus<NexusExecutionPlan>(
      url,
      key,
      `execution_plans?select=id,plan_body,plan_hash,requires_mfa,status&id=eq.${encodeURIComponent(input.planId)}&limit=1`
    );
    plan = plans[0];
  } catch {
    return {
      ok: false,
      message: "Unable to read execution plan for hash verification (fail-closed).",
    };
  }

  if (!plan) {
    return { ok: false, message: "Execution plan not found." };
  }
  if (plan.status !== "pending") {
    return {
      ok: false,
      message: `Plan is already ${plan.status}; no action taken.`,
    };
  }
  if (plan.plan_hash !== input.expectedPlanHash) {
    return {
      ok: false,
      message: "Plan hash mismatch against submitted form — blocked (fail-closed).",
    };
  }

  const hashCheck = await verifyPlanHash(plan.plan_body, plan.plan_hash);
  if (!hashCheck.valid) {
    return {
      ok: false,
      message: `Canonical plan_body SHA-256 mismatch (computed ${hashCheck.computedHash.slice(0, 12)}… vs stored ${plan.plan_hash.slice(0, 12)}…) — blocked (fail-closed).`,
    };
  }

  if (plan.requires_mfa && !input.owner.mfaVerified) {
    return {
      ok: false,
      message:
        "GLB-SEC-004: This plan requires a verified MFA (AAL2/TOTP/WebAuthn) owner session to approve or reject.",
    };
  }

  const approverAliases = [input.owner.userId, input.owner.email].filter(Boolean);

  const rpcRes = await fetch(`${url}/rest/v1/rpc/decide_execution_plan`, {
    method: "POST",
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Profile": "nexus",
      "Accept-Profile": "nexus",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      p_plan_id: input.planId,
      p_expected_plan_hash: input.expectedPlanHash,
      p_decision: input.decision,
      p_approver_user_id: input.owner.userId,
      p_mfa_verified: input.owner.mfaVerified,
      p_mfa_amr: input.owner.mfaAmr,
      p_note: input.note?.trim() || null,
      p_approver_aliases: approverAliases,
    }),
    cache: "no-store",
  });

  if (!rpcRes.ok) {
    const errText = await rpcRes.text();
    if (rpcRes.status === 404 || errText.includes("PGRST202")) {
      return {
        ok: false,
        message:
          "RPC nexus.decide_execution_plan is not deployed yet. Apply sql/002_approval_inbox_hardening.sql first.",
      };
    }
    if (rpcRes.status === 403 || errText.includes("42501")) {
      return {
        ok: false,
        message:
          "Permission denied: ensure EXECUTE on nexus.decide_execution_plan is granted to service_role and policy checks pass.",
      };
    }
    return {
      ok: false,
      message: `Atomic decision RPC failed (HTTP ${rpcRes.status}).`,
    };
  }

  const rpcJson = (await rpcRes.json()) as {
    decision?: string;
    bound_plan_hash?: string;
    workflow_state?: string;
  };

  return {
    ok: true,
    message: `Atomically ${rpcJson.decision ?? input.decision} (bound to ${(rpcJson.bound_plan_hash ?? plan.plan_hash).slice(0, 12)}…) → workflow ${rpcJson.workflow_state ?? "updated"}.`,
  };
}

export interface ConstitutionActionInput {
  orgId: string;
  version: string;
  contentYaml: string;
  compiledJson: Record<string, unknown>;
  contentSha256: string;
  parentVersionId: string | null;
  owner: VerifiedOwnerSession;
}

export interface ConstitutionActionResult {
  ok: boolean;
  message: string;
}

export async function activateConstitutionVersion(
  input: ConstitutionActionInput
): Promise<ConstitutionActionResult> {
  const { url, key } = getConfig();
  if (!url || !key) {
    return {
      ok: false,
      message: "Missing NEXUS_SUPABASE_URL or NEXUS_SUPABASE_SERVICE_ROLE_KEY.",
    };
  }

  const rpcRes = await fetch(
    `${url}/rest/v1/rpc/activate_constitution_version`,
    {
      method: "POST",
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        "Content-Profile": "nexus",
        "Accept-Profile": "nexus",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        p_org_id: input.orgId,
        p_version: input.version,
        p_content_yaml: input.contentYaml,
        p_compiled_json: input.compiledJson,
        p_content_sha256: input.contentSha256,
        p_parent_version_id: input.parentVersionId,
        p_activated_by: input.owner.email || input.owner.userId,
        p_mfa_verified: input.owner.mfaVerified,
        p_mfa_amr: input.owner.mfaAmr,
      }),
      cache: "no-store",
    }
  );

  if (!rpcRes.ok) {
    const errText = await rpcRes.text();
    if (rpcRes.status === 404 || errText.includes("PGRST202")) {
      return {
        ok: false,
        message:
          "RPC nexus.activate_constitution_version is not deployed yet. Apply sql/003_constitution_editor.sql first.",
      };
    }
    if (rpcRes.status === 403 || errText.includes("42501")) {
      return {
        ok: false,
        message:
          "Blocked: ensure AAL2 TOTP MFA is verified and all 5 locked safety invariants remain intact.",
      };
    }
    return {
      ok: false,
      message: `Constitution activation RPC failed (HTTP ${rpcRes.status}).`,
    };
  }

  return {
    ok: true,
    message: `Constitution v${input.version} activated (sha256: ${input.contentSha256.slice(0, 12)}…).`,
  };
}

export interface WorkflowOrderInput {
  orgId: string;
  projectId: string;
  title: string;
  idempotencyKey: string;
  planBody: Record<string, unknown>;
  planHash: string;
  riskTier: "low" | "medium" | "high" | "critical";
  requiresMfa: boolean;
  owner: VerifiedOwnerSession;
}

export interface WorkflowOrderResult {
  ok: boolean;
  message: string;
}

export async function createWorkflowWithPlan(
  input: WorkflowOrderInput
): Promise<WorkflowOrderResult> {
  const { url, key } = getConfig();
  if (!url || !key) {
    return {
      ok: false,
      message: "Missing NEXUS_SUPABASE_URL or NEXUS_SUPABASE_SERVICE_ROLE_KEY.",
    };
  }

  const rpcRes = await fetch(`${url}/rest/v1/rpc/create_workflow_with_plan`, {
    method: "POST",
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Profile": "nexus",
      "Accept-Profile": "nexus",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      p_org_id: input.orgId,
      p_project_id: input.projectId,
      p_title: input.title,
      p_idempotency_key: input.idempotencyKey,
      p_requested_by: input.owner.email || input.owner.userId,
      p_plan_body: input.planBody,
      p_plan_hash: input.planHash,
      p_risk_tier: input.riskTier,
      p_requires_mfa: input.requiresMfa,
      p_mfa_verified: input.owner.mfaVerified,
      p_mfa_amr: input.owner.mfaAmr,
    }),
    cache: "no-store",
  });

  if (!rpcRes.ok) {
    const errText = await rpcRes.text();
    if (rpcRes.status === 404 || errText.includes("PGRST202")) {
      return {
        ok: false,
        message:
          "RPC nexus.create_workflow_with_plan is not deployed yet. Apply sql/004_workflow_composer_and_events.sql first.",
      };
    }
    if (rpcRes.status === 403 || errText.includes("42501")) {
      return {
        ok: false,
        message:
          "Blocked: high/critical or MFA-flagged plans require an AAL2 TOTP session.",
      };
    }
    return {
      ok: false,
      message: `Create workflow RPC failed (HTTP ${rpcRes.status}).`,
    };
  }

  const rpcJson = (await rpcRes.json()) as {
    idempotent_replay?: boolean;
    state?: string;
    plan_hash?: string;
  };

  if (rpcJson.idempotent_replay) {
    return {
      ok: true,
      message: `Existing workflow returned (idempotent replay, state: ${rpcJson.state ?? "unknown"}).`,
    };
  }

  return {
    ok: true,
    message: `Draft plan queued in Approval Inbox (sha256: ${(rpcJson.plan_hash ?? input.planHash).slice(0, 12)}…).`,
  };
}

export interface OwnerTransitionInput {
  workflowId: string;
  targetState: "Paused" | "Cancelled" | "Authorized";
  owner: VerifiedOwnerSession;
}

export async function ownerTransitionWorkflow(
  input: OwnerTransitionInput
): Promise<WorkflowOrderResult> {
  const { url, key } = getConfig();
  if (!url || !key) {
    return {
      ok: false,
      message: "Missing NEXUS_SUPABASE_URL or NEXUS_SUPABASE_SERVICE_ROLE_KEY.",
    };
  }

  const rpcRes = await fetch(
    `${url}/rest/v1/rpc/owner_transition_workflow`,
    {
      method: "POST",
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        "Content-Profile": "nexus",
        "Accept-Profile": "nexus",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        p_workflow_id: input.workflowId,
        p_target_state: input.targetState,
        p_actor_user_id: input.owner.email || input.owner.userId,
        p_mfa_verified: input.owner.mfaVerified,
        p_mfa_amr: input.owner.mfaAmr,
      }),
      cache: "no-store",
    }
  );

  if (!rpcRes.ok) {
    const errText = await rpcRes.text();
    if (rpcRes.status === 404 || errText.includes("PGRST202")) {
      return {
        ok: false,
        message:
          "RPC nexus.owner_transition_workflow is not deployed yet. Apply sql/005_execution_worker_ledger.sql first.",
      };
    }
    if (rpcRes.status === 403 || errText.includes("42501")) {
      return {
        ok: false,
        message:
          "Transition blocked: resuming requires an approved plan matching current_plan_hash (and AAL2 MFA if flagged).",
      };
    }
    return {
      ok: false,
      message: `Lifecycle transition RPC failed (HTTP ${rpcRes.status}).`,
    };
  }

  const rpcJson = (await rpcRes.json()) as {
    previous_state?: string;
    state?: string;
  };

  return {
    ok: true,
    message: `Workflow transitioned ${rpcJson.previous_state ?? ""} → ${rpcJson.state ?? input.targetState}.`,
  };
}

// --- Slice v7 surgical additions (append-only) ---

export interface WorkerReadinessFlags {
  worker_token_configured: boolean;
  runtime_read_token_configured: boolean;
  auth_configured: boolean;
  owner_allowlist_count: number;
}

export interface ReviseExecutionPlanParams {
  workflowId: string;
  actorUserId: string;
  planBody: Record<string, unknown>;
  planHash: string;
  riskTier?: "low" | "medium" | "high" | "critical";
  requiresMfa?: boolean;
  policyVersion?: string;
  mfaVerified?: boolean;
  mfaAmr?: string[];
  reason?: string;
}

export interface ReviseExecutionPlanResult {
  workflow_id: string;
  workflow_state: string;
  current_plan_hash: string;
  superseded_plan_id: string;
  new_plan_id: string;
  new_plan_version: number;
  invalidated_approvals_count: number;
}

export interface AuditTimelineEntry {
  occurred_at: string | null;
  source_table: "execution_plans" | "approvals" | "workflow_steps" | "evidence_artifacts";
  record_id: string;
  event_label: string;
  actor: string | null;
  detail: Record<string, unknown>;
}

export function getWorkerReadinessFlags(): WorkerReadinessFlags {
  const allowlistCount = (process.env.NEXUS_OWNER_USER_IDS ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean).length;

  const authConfigured = Boolean(
    process.env.NEXUS_AUTH_SUPABASE_URL?.trim() &&
      process.env.NEXUS_AUTH_SUPABASE_ANON_KEY?.trim() &&
      process.env.NEXUS_SUPABASE_URL?.trim() &&
      process.env.NEXUS_SUPABASE_SERVICE_ROLE_KEY?.trim()
  );

  return {
    worker_token_configured: Boolean(process.env.NEXUS_WORKER_TOKEN?.trim()),
    runtime_read_token_configured: Boolean(process.env.NEXUS_RUNTIME_READ_TOKEN?.trim()),
    auth_configured: authConfigured,
    owner_allowlist_count: allowlistCount,
  };
}

export async function reviseExecutionPlan(
  params: ReviseExecutionPlanParams
): Promise<ReviseExecutionPlanResult> {
  const baseUrl = process.env.NEXUS_SUPABASE_URL?.trim();
  const serviceKey = process.env.NEXUS_SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!baseUrl || !serviceKey) {
    throw new Error("nexus_supabase_service_unconfigured");
  }

  const res = await fetch(`${baseUrl}/rest/v1/rpc/revise_execution_plan`, {
    method: "POST",
    cache: "no-store",
    headers: {
      "Content-Type": "application/json",
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      "Content-Profile": "nexus",
      "Accept-Profile": "nexus",
    },
    body: JSON.stringify({
      p_workflow_id: params.workflowId,
      p_actor_user_id: params.actorUserId,
      p_plan_body: params.planBody,
      p_plan_hash: params.planHash,
      p_risk_tier: params.riskTier ?? null,
      p_requires_mfa: params.requiresMfa ?? null,
      p_policy_version: params.policyVersion ?? null,
      p_mfa_verified: params.mfaVerified ?? false,
      p_mfa_amr: params.mfaAmr ?? [],
      p_reason: params.reason ?? null,
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`revise_execution_plan_failed:${res.status}:${body}`);
  }

  const rows = (await res.json()) as ReviseExecutionPlanResult[];
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error("revise_execution_plan_empty");
  }
  return rows[0];
}

export async function fetchAuditTimeline(workflowId: string): Promise<AuditTimelineEntry[]> {
  const baseUrl = process.env.NEXUS_SUPABASE_URL?.trim();
  const serviceKey = process.env.NEXUS_SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!baseUrl || !serviceKey) {
    throw new Error("nexus_supabase_service_unconfigured");
  }

  const res = await fetch(`${baseUrl}/rest/v1/rpc/list_audit_timeline`, {
    method: "POST",
    cache: "no-store",
    headers: {
      "Content-Type": "application/json",
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      "Content-Profile": "nexus",
      "Accept-Profile": "nexus",
    },
    body: JSON.stringify({ p_workflow_id: workflowId }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`list_audit_timeline_failed:${res.status}:${body}`);
  }

  return (await res.json()) as AuditTimelineEntry[];
}

// Append-only additions for apps/command-web/src/lib/nexus-db.ts

export interface ControlPlaneHealth {
  db_ok: boolean;
  rpc_count: number;
  workflow_count: number;
  pending_plan_count: number;
  active_lease_count: number;
}

export interface WorkflowCostSummary {
  workflow_id: string;
  step_count: number;
  completed_step_count: number;
  failed_step_count: number;
  total_cost_usd: number | string;
  artifact_count: number;
}

export interface LatestWorkflowPlan {
  workflow_id: string;
  plan_id: string;
  plan_version: number;
  risk_tier: "low" | "medium" | "high" | "critical";
  requires_mfa: boolean;
  policy_version: string;
  status: "pending" | "approved" | "superseded" | "rejected" | "executed";
  plan_hash: string;
}

function getNexusRestConfig(): { baseUrl: string; serviceKey: string } {
  const baseUrl = process.env.NEXUS_SUPABASE_URL?.trim();
  const serviceKey = process.env.NEXUS_SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!baseUrl || !serviceKey) {
    throw new Error("nexus_supabase_service_unconfigured");
  }
  return { baseUrl, serviceKey };
}

export async function fetchControlPlaneHealth(): Promise<ControlPlaneHealth> {
  const { baseUrl, serviceKey } = getNexusRestConfig();
  const res = await fetch(`${baseUrl}/rest/v1/rpc/get_control_plane_health`, {
    method: "POST",
    cache: "no-store",
    headers: {
      "Content-Type": "application/json",
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      "Content-Profile": "nexus",
      "Accept-Profile": "nexus",
    },
    body: JSON.stringify({}),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`get_control_plane_health_failed:${res.status}:${text}`);
  }

  const rows = (await res.json()) as ControlPlaneHealth[];
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error("get_control_plane_health_empty");
  }
  return rows[0];
}

export async function fetchWorkflowCostSummary(
  workflowId: string
): Promise<WorkflowCostSummary> {
  const { baseUrl, serviceKey } = getNexusRestConfig();
  const res = await fetch(`${baseUrl}/rest/v1/rpc/get_workflow_cost_summary`, {
    method: "POST",
    cache: "no-store",
    headers: {
      "Content-Type": "application/json",
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      "Content-Profile": "nexus",
      "Accept-Profile": "nexus",
    },
    body: JSON.stringify({ p_workflow_id: workflowId }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`get_workflow_cost_summary_failed:${res.status}:${text}`);
  }

  const rows = (await res.json()) as WorkflowCostSummary[];
  if (!Array.isArray(rows) || rows.length === 0) {
    return {
      workflow_id: workflowId,
      step_count: 0,
      completed_step_count: 0,
      failed_step_count: 0,
      total_cost_usd: 0,
      artifact_count: 0,
    };
  }
  return rows[0];
}

export async function fetchLatestWorkflowPlans(): Promise<LatestWorkflowPlan[]> {
  const { baseUrl, serviceKey } = getNexusRestConfig();
  const res = await fetch(`${baseUrl}/rest/v1/rpc/list_latest_plans_for_workflows`, {
    method: "POST",
    cache: "no-store",
    headers: {
      "Content-Type": "application/json",
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      "Content-Profile": "nexus",
      "Accept-Profile": "nexus",
    },
    body: JSON.stringify({}),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`list_latest_plans_for_workflows_failed:${res.status}:${text}`);
  }

  return (await res.json()) as LatestWorkflowPlan[];
}

// --- Slice v12-v13 surgical additions (append-only) ---

export interface WorkerHeartbeatEntry {
  worker_id: string;
  status: "idle" | "busy" | "paused" | "error";
  active_workflow_id: string | null;
  last_seen_at: string;
  last_error: string | null;
  metadata: Record<string, unknown>;
}

export interface WorkerFleetStatus {
  org_id: string;
  worker_pickup_paused: boolean;
  pause_reason: string | null;
  control_updated_by: string | null;
  control_updated_at: string | null;
  workers: WorkerHeartbeatEntry[];
}

export interface RecordedHeartbeatResult {
  worker_id: string;
  status: string;
  last_seen_at: string;
  worker_pickup_paused: boolean;
  pause_reason: string | null;
}

export interface RecoveredLeaseRow {
  recovered_workflow_id: string;
  new_state: string;
  new_attempt_count: number;
  max_attempts: number;
}

async function callNexusRpc<T>(rpcName: string, payload: Record<string, unknown>): Promise<T> {
  const baseUrl = process.env.NEXUS_SUPABASE_URL?.trim();
  const serviceKey = process.env.NEXUS_SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!baseUrl || !serviceKey) {
    throw new Error("nexus_supabase_service_unconfigured");
  }

  const res = await fetch(`${baseUrl}/rest/v1/rpc/${rpcName}`, {
    method: "POST",
    cache: "no-store",
    headers: {
      "Content-Type": "application/json",
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      "Content-Profile": "nexus",
      "Accept-Profile": "nexus",
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`${rpcName}_failed:${res.status}:${text}`);
  }

  return (await res.json()) as T;
}

export async function recordWorkerHeartbeat(params: {
  workerId: string;
  orgId?: string;
  status?: "idle" | "busy" | "paused" | "error";
  activeWorkflowId?: string | null;
  lastError?: string | null;
  metadata?: Record<string, unknown>;
}): Promise<RecordedHeartbeatResult> {
  const rows = await callNexusRpc<RecordedHeartbeatResult[]>("record_worker_heartbeat", {
    p_worker_id: params.workerId,
    p_org_id: params.orgId ?? "mbanatao",
    p_status: params.status ?? "idle",
    p_active_workflow_id: params.activeWorkflowId ?? null,
    p_last_error: params.lastError ?? null,
    p_metadata: params.metadata ?? {},
  });
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error("record_worker_heartbeat_empty");
  }
  return rows[0];
}

export async function setWorkerPickupPaused(params: {
  orgId: string;
  paused: boolean;
  actorUserId: string;
  reason?: string | null;
}): Promise<{
  org_id: string;
  worker_pickup_paused: boolean;
  pause_reason: string | null;
  updated_by: string | null;
  updated_at: string;
}> {
  const rows = await callNexusRpc<
    Array<{
      org_id: string;
      worker_pickup_paused: boolean;
      pause_reason: string | null;
      updated_by: string | null;
      updated_at: string;
    }>
  >("set_worker_pickup_paused", {
    p_org_id: params.orgId,
    p_paused: params.paused,
    p_actor_user_id: params.actorUserId,
    p_reason: params.reason ?? null,
  });
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error("set_worker_pickup_paused_empty");
  }
  return rows[0];
}

export async function fetchWorkerFleetStatus(orgId = "mbanatao"): Promise<WorkerFleetStatus> {
  const rows = await callNexusRpc<WorkerFleetStatus[]>("get_worker_fleet_status", {
    p_org_id: orgId,
  });
  if (!Array.isArray(rows) || rows.length === 0) {
    return {
      org_id: orgId,
      worker_pickup_paused: false,
      pause_reason: null,
      control_updated_by: null,
      control_updated_at: null,
      workers: [],
    };
  }
  return rows[0];
}

export async function recoverExpiredLeases(
  orgId = "mbanatao",
  limit = 25
): Promise<RecoveredLeaseRow[]> {
  return callNexusRpc<RecoveredLeaseRow[]>("recover_expired_leases", {
    p_org_id: orgId,
    p_limit: limit,
  });
}

// --- Phase 3 surgical additions (append-only): AI routing & spend controls ---

export type NexusProviderKey = "google_gemini" | "openai" | "anthropic";
export type NexusTier = "fast" | "balanced" | "heavy";

export interface RoutingChainEntry {
  provider: NexusProviderKey;
  model: string;
}

export interface SpendRoutingControls {
  max_workflow_spend_usd: number;
  max_daily_spend_usd: number;
  max_step_retries: number;
  routing_chains: Partial<Record<NexusTier, RoutingChainEntry[]>> | null;
  worker_pickup_paused: boolean;
  spend_paused: boolean;
  spend_pause_reason: string | null;
  updated_by: string | null;
  updated_at: string | null;
}

export interface ProviderSpend {
  spend_usd: number;
  input_tokens: number;
  output_tokens: number;
  call_count: number;
}

export interface AiLedgerEvent {
  id: string;
  created_at: string;
  workflow_id: string;
  step_index: number;
  attempt_no: number | null;
  tier: string;
  provider_key: string | null;
  model_id: string | null;
  status: string;
  http_status: number | null;
  latency_ms: number | null;
  failover_reason: string | null;
  cost_usd: number;
  detail: Record<string, unknown>;
}

export interface BudgetPausedWorkflow {
  workflow_id: string;
  title: string;
  state: string;
  pause_kind: string | null;
  spend_usd: number;
  last_error_code: string | null;
  last_error_message: string | null;
  updated_at: string;
}

export interface SpendRoutingOverview {
  org_id: string;
  spend_date_utc: string;
  controls: SpendRoutingControls;
  today_spend_usd: number;
  by_provider: Partial<Record<NexusProviderKey, ProviderSpend>>;
  recent_events: AiLedgerEvent[];
  budget_paused_workflows: BudgetPausedWorkflow[];
}

export async function fetchSpendRoutingOverview(orgId = "mbanatao"): Promise<SpendRoutingOverview> {
  return callNexusRpc<SpendRoutingOverview>("get_spend_routing_overview", { p_org_id: orgId });
}

export async function updateSpendRoutingControls(params: {
  orgId: string;
  actorUserId: string;
  maxWorkflowSpendUsd: number;
  maxDailySpendUsd: number;
  maxStepRetries: number;
  routingChains: Record<NexusTier, RoutingChainEntry[]> | null;
  owner: VerifiedOwnerSession;
}): Promise<SpendRoutingOverview> {
  return callNexusRpc<SpendRoutingOverview>("update_spend_routing_controls", {
    p_org_id: params.orgId,
    p_actor_user_id: params.actorUserId,
    p_max_workflow_spend_usd: params.maxWorkflowSpendUsd,
    p_max_daily_spend_usd: params.maxDailySpendUsd,
    p_max_step_retries: params.maxStepRetries,
    p_routing_chains: params.routingChains,
    p_mfa_verified: params.owner.mfaVerified,
    p_mfa_amr: params.owner.mfaAmr,
  });
}

export async function resumeBudgetPausedWorkflow(params: {
  workflowId: string;
  actorUserId: string;
  owner: VerifiedOwnerSession;
}): Promise<{ workflow_id: string; previous_state: string; state: string }> {
  return callNexusRpc<{ workflow_id: string; previous_state: string; state: string }>(
    "owner_resume_budget_paused_workflow",
    {
      p_workflow_id: params.workflowId,
      p_actor_user_id: params.actorUserId,
      p_mfa_verified: params.owner.mfaVerified,
      p_mfa_amr: params.owner.mfaAmr,
    }
  );
}

export async function reserveAiCallBudget(params: {
  workflowId: string;
  workerId: string;
  stepIndex: number;
  tier: NexusTier;
  estimatedCost?: number;
}): Promise<Record<string, unknown>> {
  return callNexusRpc<Record<string, unknown>>("reserve_ai_call_budget", {
    p_workflow_id: params.workflowId,
    p_worker_id: params.workerId,
    p_step_index: params.stepIndex,
    p_tier: params.tier,
    p_estimated_cost: params.estimatedCost ?? 0,
  });
}

export async function settleAiCall(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  return callNexusRpc<Record<string, unknown>>("settle_ai_call", payload);
}

// --- Phase 4 surgical additions (append-only): worker observability health ---

export interface WorkerHealthWorker {
  worker_id: string;
  status: string;
  last_seen_at: string;
  active_workflow_id: string | null;
  last_error: string | null;
  age_seconds: number;
  is_stale: boolean;
}

export interface WorkerHealth {
  org_id: string;
  checked_at: string;
  worker_pickup_paused: boolean;
  spend_paused: boolean;
  spend_pause_reason: string | null;
  queue_depth: number;
  active_workflows: number;
  budget_paused_count: number;
  active_leases: number;
  expired_leases: number;
  workers: WorkerHealthWorker[];
  today_spend_usd: number;
  max_daily_spend_usd: number;
  spend_date_utc: string;
  recent_cron_http_errors?: number;
}

export async function fetchWorkerHealth(orgId = "mbanatao"): Promise<WorkerHealth | null> {
  try {
    return await callNexusRpc<WorkerHealth>("get_worker_health", { p_org_id: orgId });
  } catch {
    return null;
  }
}

// --- Phase 5 surgical additions (append-only): dead-letter reaper & AAL2 retry ---

export interface ReapExpiredLeasesResult {
  org_id: string;
  reaped_count: number;
  dead_lettered_count: number;
  dead_lettered_ids: string[];
}

export async function reapExpiredWorkflowLeases(
  orgId = "mbanatao",
  limit = 25
): Promise<ReapExpiredLeasesResult> {
  const res = await callNexusRpc<ReapExpiredLeasesResult>(
    "reap_expired_workflow_leases",
    {
      p_org_id: orgId,
      p_limit: limit,
    }
  );
  return {
    org_id: res?.org_id ?? orgId,
    reaped_count: Number(res?.reaped_count ?? 0),
    dead_lettered_count: Number(res?.dead_lettered_count ?? 0),
    dead_lettered_ids: Array.isArray(res?.dead_lettered_ids)
      ? res.dead_lettered_ids
      : [],
  };
}

export interface RetryDeadLetterWorkflowResult {
  workflow_id: string;
  previous_state: string;
  new_state: string;
  lease_retry_count: number;
  dead_letter_reason: string | null;
  actor_user_id: string;
  reason: string;
}

export async function retryDeadLetterWorkflow(params: {
  workflowId: string;
  actorUserId: string;
  mfaVerified: boolean;
  reason?: string | null;
}): Promise<RetryDeadLetterWorkflowResult> {
  return callNexusRpc<RetryDeadLetterWorkflowResult>(
    "owner_retry_dead_letter_workflow",
    {
      p_workflow_id: params.workflowId,
      p_actor_user_id: params.actorUserId,
      p_mfa_verified: params.mfaVerified,
      p_reason: params.reason ?? null,
    }
  );
}


// Phase 6: Project-filtered dashboard summary & worker alert RPCs

export interface ProjectDashboardSummary {
  project_key: string | null;
  project_filter: string;
  projects: Array<{
    project_key: string;
    display_name: string;
    status: string;
  }>;
  workflow_counts: {
    total: number;
    awaiting_approval: number;
    authorized: number;
    running: number;
    paused: number;
    blocked: number;
    escalated: number;
    verifying: number;
    completed: number;
    failed: number;
    cancelled: number;
    dead_lettered: number;
  };
  today_utc_spend_usd: number;
  today_utc_calls: number;
  active_leases: number;
  budget_paused_count: number;
}

export interface WorkerAlert {
  code:
    | "dead_letter_present"
    | "budget_paused_present"
    | "worker_stale"
    | "provider_quota_exhausted"
    | string;
  severity: "high" | "medium" | "info" | string;
  count: number;
  message: string;
}

export async function fetchProjectDashboardSummary(
  projectKey?: string | null
): Promise<ProjectDashboardSummary | null> {
  const { url, key } = getConfig();
  if (!url || !key) return null;

  const res = await fetch(`${url}/rest/v1/rpc/get_project_dashboard_summary`, {
    method: "POST",
    cache: "no-store",
    headers: {
      "Content-Type": "application/json",
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Profile": "nexus",
      "Accept-Profile": "nexus",
    },
    body: JSON.stringify({
      p_project_key: projectKey ?? null,
    }),
  });

  if (!res.ok) {
    return null;
  }

  const data = (await res.json()) as ProjectDashboardSummary | null;
  return data && typeof data === "object" ? data : null;
}

export async function fetchWorkerAlerts(
  staleAfterSeconds = 900
): Promise<WorkerAlert[]> {
  const { url, key } = getConfig();
  if (!url || !key) return [];

  const res = await fetch(`${url}/rest/v1/rpc/get_worker_alerts`, {
    method: "POST",
    cache: "no-store",
    headers: {
      "Content-Type": "application/json",
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Profile": "nexus",
      "Accept-Profile": "nexus",
    },
    body: JSON.stringify({
      p_stale_after_seconds: staleAfterSeconds,
    }),
  });

  if (!res.ok) {
    return [];
  }

  const data = await res.json();
  return Array.isArray(data) ? (data as WorkerAlert[]) : [];
}

// ---------------------------------------------------------------------------
// Phase 7 — Per-project runtime policies, budget guard & sanitized audit export
// ---------------------------------------------------------------------------

export interface ProjectRuntimePolicy {
  project_id?: string;
  project_key: string;
  org_id?: string;
  daily_spend_cap_usd: number;
  per_call_cap_usd: number;
  allowed_providers: string[];
  zdr_required: boolean;
  paused: boolean;
  pause_reason: string | null;
  updated_by?: string | null;
  updated_at?: string | null;
}

export interface ProjectRuntimeGuardResult {
  allowed: boolean;
  reason: string | null;
  project_key: string;
  provider: string | null;
  today_utc_spend_usd: number;
  daily_spend_cap_usd: number;
  per_call_cap_usd: number;
  remaining_daily_usd: number;
  allowed_providers: string[];
  zdr_required: boolean;
  paused: boolean;
}

export interface AuditExportBundle {
  generated_at: string;
  project_filter: string;
  window_days: number;
  row_limit: number;
  row_count: number;
  policies: ProjectRuntimePolicy[];
  workflows: Array<{
    id: string;
    project_key: string;
    title: string;
    state: string;
    requested_by: string;
    spend_usd: number | null;
    lease_retry_count: number | null;
    dead_letter_reason: string | null;
    created_at: string;
    updated_at: string;
  }>;
  workflow_steps: Array<{
    id: string;
    workflow_id: string;
    project_key: string;
    step_index: number;
    step_key: string;
    capability_id: string;
    state: string;
    provider_model_used: string | null;
    cost_usd: number | null;
    started_at: string | null;
    completed_at: string | null;
    created_at: string;
  }>;
  ai_calls: Array<{
    id: string;
    workflow_id: string | null;
    project_key: string;
    tier: string;
    provider_key: string | null;
    model_id: string | null;
    status: string;
    http_status: number | null;
    latency_ms: number | null;
    failover_reason: string | null;
    input_tokens: number | null;
    output_tokens: number | null;
    estimated: boolean | null;
    cost_usd: number | null;
    worker_id: string | null;
    created_at: string;
  }>;
}

export async function fetchProjectRuntimePolicies(
  projectKey?: string | null
): Promise<ProjectRuntimePolicy[]> {
  const { url, key } = getConfig();
  if (!url || !key) return [];

  const bundle = await exportProjectAuditBundle({
    projectKey: projectKey ?? null,
    days: 1,
    limit: 1,
  }).catch(() => null);

  if (!bundle || !Array.isArray(bundle.policies)) return [];
  return bundle.policies.map((p) => ({
    ...p,
    daily_spend_cap_usd: Number(p.daily_spend_cap_usd ?? 0),
    per_call_cap_usd: Number(p.per_call_cap_usd ?? 0),
    allowed_providers: Array.isArray(p.allowed_providers) ? p.allowed_providers : [],
    zdr_required: Boolean(p.zdr_required),
    paused: Boolean(p.paused),
    pause_reason: p.pause_reason ?? null,
  }));
}

export async function checkProjectRuntimeGuard(input: {
  projectKey: string;
  provider: string;
  estimatedCostUsd?: number;
}): Promise<ProjectRuntimeGuardResult> {
  const { url, key } = getConfig();
  if (!url || !key) {
    throw new Error("supabase_not_configured");
  }

  const res = await fetch(`${url}/rest/v1/rpc/check_project_runtime_guard`, {
    method: "POST",
    cache: "no-store",
    headers: {
      "Content-Type": "application/json",
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Profile": "nexus",
      "Accept-Profile": "nexus",
    },
    body: JSON.stringify({
      p_project_key: input.projectKey,
      p_provider: input.provider,
      p_estimated_cost_usd: Number(input.estimatedCostUsd ?? 0),
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`check_project_runtime_guard_failed:${res.status}:${errText}`);
  }

  return (await res.json()) as ProjectRuntimeGuardResult;
}

export async function upsertProjectRuntimePolicy(input: {
  projectKey: string;
  dailySpendCapUsd: number;
  perCallCapUsd: number;
  allowedProviders: string[];
  zdrRequired: boolean;
  paused: boolean;
  pauseReason: string | null;
  actorUserId: string;
  mfaVerified: boolean;
}): Promise<ProjectRuntimePolicy> {
  const { url, key } = getConfig();
  if (!url || !key) {
    throw new Error("supabase_not_configured");
  }

  const res = await fetch(`${url}/rest/v1/rpc/upsert_project_runtime_policy`, {
    method: "POST",
    cache: "no-store",
    headers: {
      "Content-Type": "application/json",
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Profile": "nexus",
      "Accept-Profile": "nexus",
    },
    body: JSON.stringify({
      p_project_key: input.projectKey,
      p_daily_spend_cap_usd: input.dailySpendCapUsd,
      p_per_call_cap_usd: input.perCallCapUsd,
      p_allowed_providers: input.allowedProviders,
      p_zdr_required: input.zdrRequired,
      p_paused: input.paused,
      p_pause_reason: input.pauseReason,
      p_actor_user_id: input.actorUserId,
      p_mfa_verified: input.mfaVerified,
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`upsert_project_runtime_policy_failed:${res.status}:${errText}`);
  }

  return (await res.json()) as ProjectRuntimePolicy;
}

export async function exportProjectAuditBundle(input?: {
  projectKey?: string | null;
  days?: number;
  limit?: number;
}): Promise<AuditExportBundle> {
  const { url, key } = getConfig();
  if (!url || !key) {
    throw new Error("supabase_not_configured");
  }

  const res = await fetch(`${url}/rest/v1/rpc/export_project_audit_bundle`, {
    method: "POST",
    cache: "no-store",
    headers: {
      "Content-Type": "application/json",
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Profile": "nexus",
      "Accept-Profile": "nexus",
    },
    body: JSON.stringify({
      p_project_key: input?.projectKey ?? null,
      p_days: input?.days ?? 30,
      p_limit: input?.limit ?? 200,
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`export_project_audit_bundle_failed:${res.status}:${errText}`);
  }

  return (await res.json()) as AuditExportBundle;
}
