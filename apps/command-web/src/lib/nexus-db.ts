export interface NexusProject {
  id: string;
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
  version: string;
  status: string;
  content_sha256: string;
  activated_by: string | null;
  activated_at: string | null;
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
  };
  projects: NexusProject[];
  chiefs: NexusChief[];
  providers: NexusProvider[];
  models: NexusModel[];
  activeConstitution: NexusConstitution | null;
  policyRules: NexusPolicyRule[];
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
    throw new Error(`Nexus REST ${path} failed with HTTP ${res.status}`);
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
      },
      projects: [],
      chiefs: [],
      providers: [],
      models: [],
      activeConstitution: null,
      policyRules: [],
    };
  }

  try {
    const [
      projects,
      chiefs,
      providers,
      models,
      constitutions,
      policyRules,
      pendingApprovals,
    ] = await Promise.all([
      queryNexus<NexusProject>(
        url,
        key,
        "projects?select=id,project_key,display_name,sensitivity_tier,zdr_required,is_pilot,status&order=project_key.asc"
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
        "constitution_versions?select=id,version,status,content_sha256,activated_by,activated_at&status=eq.active&order=activated_at.desc&limit=1"
      ),
      queryNexus<NexusPolicyRule>(
        url,
        key,
        "policy_rules?select=id,project_id,rule_key,precedence_layer,effect,capability_pattern,resource_pattern,rationale&order=rule_key.asc"
      ),
      queryNexus<{ id: string }>(
        url,
        key,
        "approvals?select=id&decision=eq.pending"
      ),
    ]);

    return {
      configured: true,
      fetchedAt,
      counts: {
        projects: projects.length,
        chiefs: chiefs.length,
        providers: providers.length,
        models: models.length,
        constitutions: constitutions.length,
        policyRules: policyRules.length,
        pendingApprovals: pendingApprovals.length,
      },
      projects,
      chiefs,
      providers,
      models,
      activeConstitution: constitutions[0] ?? null,
      policyRules,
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
      },
      projects: [],
      chiefs: [],
      providers: [],
      models: [],
      activeConstitution: null,
      policyRules: [],
    };
  }
}
