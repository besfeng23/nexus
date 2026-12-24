import { fetchControlPlaneHealth, fetchLatestWorkflowPlans, fetchNexusOverview, fetchProjectDashboardSummary, fetchProjectRuntimePolicies, fetchSpendRoutingOverview, fetchWorkerAlerts, fetchWorkerFleetStatus, fetchWorkerHealth, getWorkerReadinessFlags } from "@/lib/nexus-db";
import { validateProjectFilterKey } from "@/lib/project-filter.mjs";
import { ProjectFilterBar } from "@/app/components/project-filter-bar";
import { ProjectPolicyStrip } from "@/app/components/project-policy-strip";
import { WorkerAlertBanner } from "@/app/components/worker-alert-banner";
import { getOwnerSessionFromRequest } from "@/lib/owner-auth";
import { ApprovalInbox } from "@/app/components/approval-inbox";
import { BuildTheatre } from "@/app/components/build-theatre";
import { ConstitutionEditor } from "@/app/components/constitution-editor";
import {
  OwnerSignInCard,
  OwnerSignOutButton,
} from "@/app/components/owner-auth-card";
import { OwnerMfaCard } from "@/app/components/owner-mfa-card";
import { ControlPlaneHealthStrip } from "@/app/components/control-plane-health-strip";
import { WorkerReadinessCard } from "@/app/components/worker-readiness-card";
import { WorkerHeartbeatPanel } from "@/app/components/worker-heartbeat-panel";
import { AiRoutingSpendPanel } from "@/app/components/ai-routing-spend-panel";

export const dynamic = "force-dynamic";
export const revalidate = 0;

function effectBadgeClass(effect: string) {
  if (effect === "deny") return "badge badge-deny";
  if (effect === "require_mfa" || effect === "require_approval")
    return "badge badge-warn";
  return "badge badge-ok";
}

export default async function PandoraCommandPage({
  searchParams,
}: {
  searchParams?: Promise<{ project?: string | string[] }>;
}) {
  const auth = await getOwnerSessionFromRequest();

  if (!auth.ok) {
    return (
      <main className="nexus-shell">
        <header className="nexus-header">
          <div>
            <p className="nexus-eyebrow">
              Pandora Command · Nexus Control Plane
            </p>
            <h1 className="nexus-title">Governance & Orchestration</h1>
            <p className="nexus-subtitle">
              Sydney <code>nexus</code> schema · Force RLS · Zero AWS ·
              Fail-closed owner gate
            </p>
          </div>
          <div className="nexus-status-pill">
            <span className="dot dot-warn" />
            {auth.reason === "unconfigured"
              ? "Auth Unconfigured"
              : "Auth Required"}
          </div>
        </header>

        <OwnerSignInCard
          statusMessage={auth.message}
          isUnconfigured={auth.reason === "unconfigured"}
        />

        <footer className="nexus-footer">
          <span>nexus.sincera.chat · Vercel mbanatao/nexus</span>
          <span>Zero control-plane data exposed without owner auth</span>
        </footer>
      </main>
    );
  }

  const resolvedSearchParams = searchParams ? await searchParams : {};
  const rawProjectParam = Array.isArray(resolvedSearchParams.project)
    ? resolvedSearchParams.project[0]
    : resolvedSearchParams.project;
  const filterValidation = validateProjectFilterKey(rawProjectParam);
  const activeProject = filterValidation.ok ? filterValidation.projectKey : null;

  const data = await fetchNexusOverview();
  const [
    latestPlans,
    controlPlaneHealth,
    workerFleet,
    spendOverview,
    workerHealth,
    dashboardSummary,
    workerAlerts,
    projectPolicies,
  ] =
    data.configured && !data.error
      ? await Promise.all([
          fetchLatestWorkflowPlans().catch(() => []),
          fetchControlPlaneHealth().catch(() => null),
          fetchWorkerFleetStatus("mbanatao").catch(() => null),
          fetchSpendRoutingOverview("mbanatao").catch(() => null),
          fetchWorkerHealth("mbanatao").catch(() => null),
          fetchProjectDashboardSummary(activeProject).catch(() => null),
          fetchWorkerAlerts(900).catch(() => []),
          fetchProjectRuntimePolicies(activeProject).catch(() => []),
        ])
      : [[], null, null, null, null, null, [], []];

  const activeProjectRow = activeProject
    ? data.projects.find((p) => p.project_key === activeProject) ?? null
    : null;
  const filteredWorkflows = activeProjectRow
    ? data.workflows.filter((w) => w.project_id === activeProjectRow.id)
    : data.workflows;
  const filteredWorkflowIds = new Set(filteredWorkflows.map((w) => w.id));
  const filteredSteps = activeProjectRow
    ? data.workflowSteps.filter((s) => filteredWorkflowIds.has(s.workflow_id))
    : data.workflowSteps;
  const filteredArtifacts = activeProjectRow
    ? data.evidenceArtifacts.filter((a) => filteredWorkflowIds.has(a.workflow_id))
    : data.evidenceArtifacts;
  const filteredPendingPlans = activeProject
    ? data.pendingPlans.filter((p) => p.project_key === activeProject)
    : data.pendingPlans;
  const filteredSpendOverview =
    spendOverview && dashboardSummary && activeProject
      ? {
          ...spendOverview,
          today_spend_usd: Number(dashboardSummary.today_utc_spend_usd ?? 0),
        }
      : spendOverview;
  const chiefByProject = new Map(data.chiefs.map((c) => [c.project_id, c]));
  const modelsByProvider = new Map<string, typeof data.models>();
  for (const m of data.models) {
    const existing = modelsByProvider.get(m.provider_id) ?? [];
    existing.push(m);
    modelsByProvider.set(m.provider_id, existing);
  }
  const projectKeyById = new Map(data.projects.map((p) => [p.id, p.project_key]));

  return (
    <main className="nexus-shell">
      <header className="nexus-header">
        <div>
          <p className="nexus-eyebrow">Pandora Command · Nexus Control Plane</p>
          <h1 className="nexus-title">Governance & Orchestration</h1>
          <p className="nexus-subtitle">
            Signed in as <code>{auth.session.email || auth.session.userId}</code>{" "}
            · {auth.session.mfaVerified ? "MFA verified (AAL2)" : "AAL1 session"}
          </p>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: "0.6rem" }}>
          <div className="nexus-status-pill">
            <span
              className={`dot ${
                data.configured && !data.error ? "dot-ok" : "dot-warn"
              }`}
            />
            {data.configured && !data.error
              ? "Live Readback"
              : data.configured
                ? "Readback Error"
                : "Awaiting Env Vars"}
          </div>
          <OwnerSignOutButton />
        </div>
      </header>

      <OwnerMfaCard
        mfaVerified={auth.session.mfaVerified}
        aal={auth.session.aal}
        hasVerifiedTotp={auth.session.hasVerifiedTotp}
        totpFactorId={auth.session.totpFactorId}
      />

      {(!data.configured || data.error) && (
        <div className="banner">
          <strong>Live database readback is not active yet.</strong>{" "}
          {data.error}
        </div>
      )}

      <section className="kpi-grid" aria-label="Live counts">
        <div className="kpi-card">
          <div className="kpi-label">Pilot Projects</div>
          <div className="kpi-value">{data.configured ? data.counts.projects : "—"}</div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">Chiefs of Staff</div>
          <div className="kpi-value">{data.configured ? data.counts.chiefs : "—"}</div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">Workflows</div>
          <div className="kpi-value">{data.configured ? data.counts.workflows : "—"}</div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">Models</div>
          <div className="kpi-value">{data.configured ? data.counts.models : "—"}</div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">Policy Rules</div>
          <div className="kpi-value">{data.configured ? data.counts.policyRules : "—"}</div>
        </div>
        <div className="kpi-card">
          <div className="kpi-label">Pending Approvals</div>
          <div className="kpi-value">
            {data.configured ? data.counts.pendingApprovals : "—"}
          </div>
        </div>
      </section>

      {data.configured && !data.error && (
        <>
          <ProjectFilterBar
            activeProject={activeProject}
            todayUtcSpendUsd={
              dashboardSummary ? Number(dashboardSummary.today_utc_spend_usd ?? 0) : null
            }
            todayUtcCalls={
              dashboardSummary ? Number(dashboardSummary.today_utc_calls ?? 0) : null
            }
          />

          <ProjectPolicyStrip
            policies={projectPolicies}
            activeProject={activeProject}
          />

          <WorkerAlertBanner alerts={workerAlerts} />

          <ApprovalInbox
            pendingPlans={filteredPendingPlans}
            recentApprovals={data.recentApprovals}
            ownerMfaVerified={auth.session.mfaVerified}
          />

          <ControlPlaneHealthStrip health={controlPlaneHealth} />

          <WorkerReadinessCard readiness={getWorkerReadinessFlags()} />

          <WorkerHeartbeatPanel fleet={workerFleet} health={workerHealth} />

          <AiRoutingSpendPanel
            overview={filteredSpendOverview}
            ownerMfaVerified={auth.session.mfaVerified}
          />

          <BuildTheatre
            projects={data.projects}
            workflows={filteredWorkflows}
            steps={filteredSteps}
            artifacts={filteredArtifacts}
            ownerMfaVerified={auth.session.mfaVerified}
            latestPlans={latestPlans}
          />

          <section className="section">
            <h2 className="section-title">
              Global Instructions & Constitution{" "}
              {data.activeConstitution ? `v${data.activeConstitution.version}` : ""}
            </h2>
            <ConstitutionEditor
              activeConstitution={data.activeConstitution}
              versions={data.constitutionVersions}
              ownerMfaVerified={auth.session.mfaVerified}
            />

            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Rule</th>
                    <th>Scope</th>
                    <th>Layer</th>
                    <th>Effect</th>
                    <th>Capability</th>
                    <th>Rationale</th>
                  </tr>
                </thead>
                <tbody>
                  {data.policyRules.map((rule) => (
                    <tr key={rule.id}>
                      <td className="mono">{rule.rule_key}</td>
                      <td>
                        {rule.project_id
                          ? projectKeyById.get(rule.project_id) ?? "project"
                          : "global"}
                      </td>
                      <td>{rule.precedence_layer}</td>
                      <td>
                        <span className={effectBadgeClass(rule.effect)}>
                          {rule.effect}
                        </span>
                      </td>
                      <td className="mono">{rule.capability_pattern}</td>
                      <td>{rule.rationale}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section className="section">
            <h2 className="section-title">Active Pilot Projects</h2>
            <div className="card-grid">
              {data.projects.map((p) => {
                const chief = chiefByProject.get(p.id);
                return (
                  <article className="card" key={p.id}>
                    <h3 className="card-title">{p.display_name}</h3>
                    <div className="mono">{p.project_key}</div>
                    <div className="meta-row">
                      <span className="badge badge-ok">{p.status}</span>
                      <span className="badge">Tier: {p.sensitivity_tier}</span>
                      {p.is_pilot && <span className="badge">V1 Pilot</span>}
                      {p.zdr_required && <span className="badge">ZDR Required</span>}
                    </div>
                    <p style={{ margin: "0.75rem 0 0", fontSize: "0.86rem" }}>
                      <strong>Chief:</strong>{" "}
                      {chief
                        ? `${chief.display_name} (${chief.chief_key}, max ${chief.max_plan_risk})`
                        : "Unassigned"}
                    </p>
                  </article>
                );
              })}
            </div>
          </section>

          <section className="section">
            <h2 className="section-title">Multi-Provider Model Registry</h2>
            <div className="card-grid">
              {data.providers.map((prov) => {
                const models = modelsByProvider.get(prov.id) ?? [];
                return (
                  <article className="card" key={prov.id}>
                    <h3 className="card-title">{prov.display_name}</h3>
                    <div className="mono">
                      {prov.provider_key} · vault:{prov.vault_secret_name}
                    </div>
                    <div className="meta-row">
                      <span
                        className={`badge ${
                          prov.enabled ? "badge-ok" : "badge-warn"
                        }`}
                      >
                        {prov.enabled ? "enabled" : "disabled"}
                      </span>
                      <span className="badge">circuit: {prov.circuit_state}</span>
                    </div>
                    <ul
                      style={{
                        margin: "0.75rem 0 0",
                        paddingLeft: "1.1rem",
                        fontSize: "0.84rem",
                      }}
                    >
                      {models.map((m) => (
                        <li key={m.id}>
                          <code>{m.model_id}</code> ({m.display_name})
                        </li>
                      ))}
                    </ul>
                  </article>
                );
              })}
            </div>
          </section>
        </>
      )}

      <footer className="nexus-footer">
        <span>nexus.sincera.chat · Vercel mbanatao/nexus</span>
        <span>Updated: {data.fetchedAt}</span>
      </footer>
    </main>
  );
}
