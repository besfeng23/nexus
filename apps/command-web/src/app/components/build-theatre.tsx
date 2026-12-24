"use client";

import { useActionState, useState } from "react";
import { useRouter } from "next/navigation";
import { AuditTimelineDrawer } from "@/app/components/audit-timeline-drawer";
import {
  submitNewWorkflowOrder,
  reviseWorkflowPlanAction,
  transitionWorkflowAction,
  type ReviseWorkflowPlanActionState,
} from "@/app/actions/workflows";
import type {
  LatestWorkflowPlan,
  NexusEvidenceArtifact,
  NexusProject,
  NexusWorkflow,
  NexusWorkflowStep,
  WorkflowOrderResult,
} from "@/lib/nexus-db";

function stateBadgeClass(state: string): string {
  const s = state.toLowerCase();
  if (s === "completed" || s === "authorized") return "badge badge-ok";
  if (s === "failed" || s === "cancelled" || s === "blocked")
    return "badge badge-deny";
  return "badge badge-warn";
}


function DeadLetterRetryControls({
  wf,
  ownerMfaVerified,
}: {
  wf: NexusWorkflow;
  ownerMfaVerified: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; message: string } | null>(
    null
  );

  const retryable =
    wf.state === "Escalated" || wf.state === "Blocked" || wf.state === "Failed";
  if (!retryable) return null;

  const leaseRetryCount = wf.lease_retry_count ?? 0;
  const maxLeaseRetries = wf.max_lease_retries ?? 3;

  async function handleRetry() {
    if (!ownerMfaVerified || busy) return;
    setBusy(true);
    setFeedback(null);
    try {
      const res = await fetch(`/api/workflows/${encodeURIComponent(wf.id)}/retry`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "Manual AAL2 retry from Build Theatre" }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        message?: string;
      };
      if (!res.ok || !data.ok) {
        setFeedback({
          ok: false,
          message: data.message || data.error || `Retry failed (HTTP ${res.status}).`,
        });
      } else {
        setFeedback({
          ok: true,
          message: "Workflow reset to Authorized (lease retries cleared).",
        });
        router.refresh();
      }
    } catch {
      setFeedback({ ok: false, message: "Network error while retrying workflow." });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="dead-letter-box">
      <div className="dead-letter-meta">
        <span className="badge badge-dead-letter">
          {wf.state === "Escalated" ? "Dead-letter" : wf.state} · {leaseRetryCount}/{maxLeaseRetries} leases
        </span>
        {wf.dead_letter_reason && (
          <span className="mono dead-letter-reason">
            reason: {wf.dead_letter_reason}
          </span>
        )}
      </div>
      <div className="dead-letter-retry-row">
        <button
          type="button"
          className="btn-retry-dead-letter"
          disabled={!ownerMfaVerified || busy}
          title={
            ownerMfaVerified
              ? "Reset lease retry counter and re-authorize workflow"
              : "AAL2 MFA required to retry dead-lettered workflows"
          }
          onClick={handleRetry}
        >
          {busy ? "Retrying…" : "Retry (AAL2)"}
        </button>
        {!ownerMfaVerified && (
          <span className="dead-letter-hint">
            Step up to AAL2 MFA above to enable manual retry.
          </span>
        )}
      </div>
      {feedback && (
        <div
          className={`approval-feedback ${
            feedback.ok ? "approval-ok" : "approval-err"
          }`}
        >
          {feedback.message}
        </div>
      )}
    </div>
  );
}

function WorkflowLifecycleControls({ wf }: { wf: NexusWorkflow }) {
  const [state, formAction, isPending] = useActionState<
    WorkflowOrderResult | null,
    FormData
  >(transitionWorkflowAction, null);

  const isTerminal = wf.state === "Completed" || wf.state === "Cancelled";
  if (isTerminal) return null;

  const canPause = wf.state !== "Paused";
  const canResume = wf.state === "Paused";

  return (
    <div style={{ marginTop: "0.65rem" }}>
      <form action={formAction} className="lifecycle-actions">
        <input type="hidden" name="workflowId" value={wf.id} />
        {canPause && (
          <button
            type="submit"
            name="targetState"
            value="Paused"
            className="btn-lifecycle"
            disabled={isPending}
          >
            Pause
          </button>
        )}
        {canResume && (
          <button
            type="submit"
            name="targetState"
            value="Authorized"
            className="btn-lifecycle btn-lifecycle-resume"
            disabled={isPending}
          >
            Resume
          </button>
        )}
        <button
          type="submit"
          name="targetState"
          value="Cancelled"
          className="btn-lifecycle btn-lifecycle-cancel"
          disabled={isPending}
        >
          Cancel
        </button>
      </form>
      {state && (
        <div
          className={`approval-feedback ${
            state.ok ? "approval-ok" : "approval-err"
          }`}
        >
          {state.message}
        </div>
      )}
    </div>
  );
}

const INITIAL_REVISE_STATE: ReviseWorkflowPlanActionState = { ok: false };

export function RevisePlanControls(props: {
  workflowId: string;
  defaultRiskTier?: "low" | "medium" | "high" | "critical";
  defaultRequiresMfa?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [state, formAction, isPending] = useActionState(
    reviseWorkflowPlanAction,
    INITIAL_REVISE_STATE
  );

  return (
    <div className="nexus-revise-wrap">
      <button
        type="button"
        className="nexus-revise-toggle"
        onClick={() => setOpen((prev) => !prev)}
      >
        {open ? "Close Revise Plan" : "Revise Plan"}
      </button>

      {open ? (
        <form action={formAction} className="nexus-revise-panel">
          <input type="hidden" name="workflow_id" value={props.workflowId} />

          <label>
            Policy Version
            <input type="text" name="policy_version" placeholder="policy-v7" />
          </label>

          <label>
            Risk Tier
            <select name="risk_tier" defaultValue={props.defaultRiskTier ?? "medium"}>
              <option value="low">low</option>
              <option value="medium">medium</option>
              <option value="high">high</option>
              <option value="critical">critical</option>
            </select>
          </label>

          <label className="nexus-checkbox-row">
            <input
              type="checkbox"
              name="requires_mfa"
              defaultChecked={Boolean(props.defaultRequiresMfa)}
            />
            Requires MFA (totp / webauthn / mfa/totp)
          </label>

          <label>
            Revision Reason
            <input type="text" name="reason" placeholder="Updated scope or constraints" />
          </label>

          <label>
            Plan Body JSON
            <textarea name="plan_body_json" rows={3} defaultValue="{}" />
          </label>

          <button type="submit" disabled={isPending}>
            {isPending ? "Revising..." : "Submit Plan Revision"}
          </button>

          {state.ok && state.message ? (
            <p className="nexus-status-banner" role="status">
              {state.message}
            </p>
          ) : null}
          {!state.ok && state.error ? (
            <p className="nexus-status-error" role="alert">
              {state.error}
            </p>
          ) : null}
        </form>
      ) : null}
    </div>
  );
}

export function BuildTheatre({
  projects,
  workflows,
  steps,
  artifacts,
  ownerMfaVerified,
  latestPlans = [],
}: {
  projects: NexusProject[];
  workflows: NexusWorkflow[];
  steps: NexusWorkflowStep[];
  artifacts: NexusEvidenceArtifact[];
  ownerMfaVerified: boolean;
  latestPlans?: LatestWorkflowPlan[];
}) {
  const latestPlanByWorkflow = new Map(latestPlans.map((lp) => [lp.workflow_id, lp]));
  const [state, formAction, isPending] = useActionState<
    WorkflowOrderResult | null,
    FormData
  >(submitNewWorkflowOrder, null);

  const projectKeyById = new Map(projects.map((p) => [p.id, p.project_key]));
  const stepsByWorkflow = new Map<string, NexusWorkflowStep[]>();
  for (const st of steps) {
    const arr = stepsByWorkflow.get(st.workflow_id) ?? [];
    arr.push(st);
    stepsByWorkflow.set(st.workflow_id, arr);
  }
  const artifactsByWorkflow = new Map<string, NexusEvidenceArtifact[]>();
  for (const art of artifacts) {
    const arr = artifactsByWorkflow.get(art.workflow_id) ?? [];
    arr.push(art);
    artifactsByWorkflow.set(art.workflow_id, arr);
  }

  const defaultOrgId = projects[0]?.org_id ?? "mbanatao";

  return (
    <section className="section">
      <h2 className="section-title">
        Build Theatre — Real Events ({workflows.length} workflows)
      </h2>

      <div className="card" style={{ marginBottom: "1rem" }}>
        <p className="nexus-eyebrow">New Order / Draft Plan</p>
        <p style={{ margin: "0 0 0.8rem", fontSize: "0.84rem", color: "#5c5347" }}>
          Queues a real hash-bound workflow into the Approval Inbox below. Draft
          orders are never auto-approved.
        </p>

        <form action={formAction} className="composer-form">
          <input type="hidden" name="orgId" value={defaultOrgId} />
          <div className="composer-grid">
            <label className="const-label">
              Project
              <select
                name="projectId"
                className="approval-note"
                required
                disabled={isPending || projects.length === 0}
              >
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.display_name} ({p.project_key})
                  </option>
                ))}
              </select>
            </label>

            <label className="const-label">
              Risk Tier
              <select
                name="riskTier"
                className="approval-note"
                defaultValue="low"
                disabled={isPending}
              >
                <option value="low">low (AAL1 draft allowed)</option>
                <option value="medium">medium (AAL1 draft allowed)</option>
                <option value="high">high (requires AAL2 TOTP)</option>
                <option value="critical">critical (requires AAL2 TOTP)</option>
              </select>
            </label>
          </div>

          <label className="const-label">
            Workflow Title
            <input
              type="text"
              name="title"
              className="approval-note"
              placeholder="e.g. Euroblend dry-run copy check for Classic Ube Latte"
              required
              disabled={isPending}
            />
          </label>

          <label className="const-label">
            Plan Summary (canonicalized & SHA-256 hashed)
            <textarea
              name="summary"
              className="const-textarea"
              rows={3}
              placeholder="Describe the exact bounded action to review before execution."
              required
              disabled={isPending}
            />
          </label>

          <div className="composer-options">
            <label className="checkbox-label">
              <input type="checkbox" name="externalWrites" disabled={isPending} />
              Requires external writes
            </label>
            <label className="checkbox-label">
              <input type="checkbox" name="requiresMfa" disabled={isPending} />
              Force MFA gate (GLB-SEC-004)
            </label>
          </div>

          <div className="approval-actions" style={{ marginTop: "0.2rem" }}>
            <button
              type="submit"
              className="btn-approve"
              disabled={isPending || projects.length === 0}
            >
              {isPending ? "Hashing & Queueing…" : "Queue Draft Plan"}
            </button>
            {!ownerMfaVerified && (
              <span style={{ fontSize: "0.78rem", color: "#5c5347", alignSelf: "center" }}>
                High/critical or MFA-flagged drafts require AAL2 above.
              </span>
            )}
          </div>
        </form>

        {state && (
          <div
            className={`approval-feedback ${
              state.ok ? "approval-ok" : "approval-err"
            }`}
          >
            {state.message}
          </div>
        )}
      </div>

      {workflows.length === 0 ? (
        <div className="card" style={{ fontSize: "0.88rem", color: "#5c5347" }}>
          No workflows recorded in Sydney yet.
        </div>
      ) : (
        <div className="theatre-list">
          {workflows.map((wf) => {
            const wfSteps = stepsByWorkflow.get(wf.id) ?? [];
            const wfArtifacts = artifactsByWorkflow.get(wf.id) ?? [];
            const hasLease = Boolean(wf.lease_owner && wf.lease_expires_at);
            return (
              <article className="card" key={wf.id}>
                <div className="meta-row" style={{ marginTop: 0, marginBottom: "0.4rem" }}>
                  <span className={stateBadgeClass(wf.state)}>{wf.state}</span>
                  <span className="badge">
                    {projectKeyById.get(wf.project_id) ?? "project"}
                  </span>
                  <span className="badge">
                    attempts: {wf.attempt_count}/{wf.max_attempts}
                  </span>
                  {hasLease && (
                    <span className="badge lease-badge">
                      lease: {wf.lease_owner} (exp{" "}
                      {new Date(wf.lease_expires_at!).toISOString().slice(11, 19)}Z)
                    </span>
                  )}
                </div>

                <h3 className="card-title">{wf.title}</h3>
                <div className="nexus-meta-row" style={{ marginTop: "0.3rem" }}>
                  <span className="nexus-meta-chip mono">key: {wf.idempotency_key}</span>
                  <span className="nexus-meta-chip mono">requested_by: {wf.requested_by}</span>
                </div>
                {wf.current_plan_hash && (
                  <div className="mono" style={{ marginTop: "0.18rem" }}>
                    plan_hash: {wf.current_plan_hash}
                  </div>
                )}
                {wf.last_error_code && (
                  <div className="approval-feedback approval-err">
                    {wf.last_error_code}: {wf.last_error_message ?? "Error"}
                  </div>
                )}

                <DeadLetterRetryControls wf={wf} ownerMfaVerified={ownerMfaVerified} />
                <WorkflowLifecycleControls wf={wf} />
                {wf.state !== "Completed" && wf.state !== "Cancelled" && (
                  <RevisePlanControls
                    workflowId={wf.id}
                    defaultRiskTier={latestPlanByWorkflow.get(wf.id)?.risk_tier}
                    defaultRequiresMfa={latestPlanByWorkflow.get(wf.id)?.requires_mfa}
                  />
                )}
                <AuditTimelineDrawer workflowId={wf.id} workflowTitle={wf.title} />

                {wfSteps.length > 0 && (
                  <div style={{ marginTop: "0.75rem" }}>
                    <div className="kpi-label" style={{ marginBottom: "0.35rem" }}>
                      Recorded Steps ({wfSteps.length})
                    </div>
                    <div className="table-wrap">
                      <table>
                        <thead>
                          <tr>
                            <th>#</th>
                            <th>Step</th>
                            <th>Capability</th>
                            <th>State</th>
                            <th>Model</th>
                            <th>Cost</th>
                          </tr>
                        </thead>
                        <tbody>
                          {wfSteps.map((st) => (
                            <tr key={st.id}>
                              <td className="mono">{st.step_index}</td>
                              <td className="mono">{st.step_key}</td>
                              <td className="mono">{st.capability_id}</td>
                              <td>
                                <span className={stateBadgeClass(st.state)}>
                                  {st.state}
                                </span>
                              </td>
                              <td className="mono">
                                {st.provider_model_used ?? "—"}
                              </td>
                              <td className="mono">${Number(st.cost_usd).toFixed(4)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                {wfArtifacts.length > 0 && (
                  <div style={{ marginTop: "0.7rem" }}>
                    <div className="kpi-label" style={{ marginBottom: "0.35rem" }}>
                      Evidence Artifacts ({wfArtifacts.length})
                    </div>
                    <div className="meta-row" style={{ marginTop: 0 }}>
                      {wfArtifacts.map((art) => (
                        <span className="badge badge-ok" key={art.id}>
                          {art.artifact_kind}: {art.content_sha256.slice(0, 10)}…
                        </span>
                      ))}
                    </div>
                  </div>
                )}

                <div
                  className="mono"
                  style={{ marginTop: "0.65rem", fontSize: "0.72rem" }}
                >
                  created: {new Date(wf.created_at).toISOString()} · updated:{" "}
                  {new Date(wf.updated_at).toISOString()}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
