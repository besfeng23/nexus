"use client";

import { useActionState } from "react";
import { submitApprovalDecision } from "@/app/actions/approvals";
import type {
  DecisionResult,
  NexusApproval,
  NexusPendingPlanView,
} from "@/lib/nexus-db";

function ApprovalCard({
  plan,
  ownerMfaVerified,
}: {
  plan: NexusPendingPlanView;
  ownerMfaVerified: boolean;
}) {
  const [state, formAction, isPending] = useActionState<
    DecisionResult | null,
    FormData
  >(submitApprovalDecision, null);

  const mfaBlocked = plan.requires_mfa && !ownerMfaVerified;
  const approveDisabled = isPending || !plan.hash_verified || mfaBlocked;
  const rejectDisabled = isPending || mfaBlocked;

  return (
    <article className="card">
      <div className="meta-row" style={{ marginTop: 0, marginBottom: "0.4rem" }}>
        <span className="badge badge-warn">pending</span>
        <span className="badge">{plan.project_key}</span>
        <span className="badge">risk: {plan.risk_tier}</span>
        <span
          className={`badge ${
            plan.hash_verified ? "badge-ok" : "badge-deny"
          }`}
        >
          {plan.hash_verified ? "hash verified" : "hash mismatch"}
        </span>
        {plan.requires_mfa && (
          <span
            className={`badge ${
              ownerMfaVerified ? "badge-ok" : "badge-deny"
            }`}
          >
            {ownerMfaVerified ? "MFA verified" : "MFA required"}
          </span>
        )}
      </div>

      <h3 className="card-title">{plan.workflow_title}</h3>
      <p style={{ margin: "0.35rem 0 0", fontSize: "0.84rem" }}>
        <strong>Requested by:</strong> <code>{plan.requested_by}</code> ·{" "}
        <strong>Policy:</strong> v{plan.policy_version} ·{" "}
        <strong>Plan v{plan.plan_version}</strong>
      </p>
      <div className="mono" style={{ marginTop: "0.4rem" }}>
        stored_hash: {plan.plan_hash}
      </div>
      {!plan.hash_verified && (
        <div className="mono" style={{ marginTop: "0.2rem", color: "#7f2e2b" }}>
          computed_hash: {plan.computed_hash}
        </div>
      )}

      <pre className="plan-body">
        {JSON.stringify(plan.plan_body, null, 2)}
      </pre>

      <form action={formAction} style={{ marginTop: "0.85rem" }}>
        <input type="hidden" name="planId" value={plan.id} />
        <input type="hidden" name="expectedPlanHash" value={plan.plan_hash} />
        <input
          type="text"
          name="note"
          className="approval-note"
          placeholder="Optional decision note (recorded in audit log)"
          disabled={isPending}
        />
        <div className="approval-actions">
          <button
            type="submit"
            name="decision"
            value="approved"
            className="btn-approve"
            disabled={approveDisabled}
          >
            {isPending ? "Submitting…" : "Approve Plan"}
          </button>
          <button
            type="submit"
            name="decision"
            value="rejected"
            className="btn-reject"
            disabled={rejectDisabled}
          >
            Reject Plan
          </button>
        </div>
      </form>

      {!plan.hash_verified && (
        <div className="approval-feedback approval-err">
          Canonical SHA-256 mismatch — Approve is locked fail-closed until
          plan_hash matches canonicalized plan_body.
        </div>
      )}

      {mfaBlocked && (
        <div className="approval-feedback approval-err">
          GLB-SEC-004: This plan requires an MFA-verified (AAL2/TOTP/WebAuthn)
          owner session to approve or reject.
        </div>
      )}

      {state && (
        <div
          className={`approval-feedback ${
            state.ok ? "approval-ok" : "approval-err"
          }`}
        >
          {state.message}
        </div>
      )}
    </article>
  );
}

export function ApprovalInbox({
  pendingPlans,
  recentApprovals,
  ownerMfaVerified,
}: {
  pendingPlans: NexusPendingPlanView[];
  recentApprovals: NexusApproval[];
  ownerMfaVerified: boolean;
}) {
  return (
    <section className="section">
      <h2 className="section-title">
        Approval Inbox ({pendingPlans.length} pending)
      </h2>

      {pendingPlans.length === 0 ? (
        <div className="card" style={{ fontSize: "0.88rem", color: "#5c5347" }}>
          No execution plans are awaiting approval.
        </div>
      ) : (
        <div className="card-grid">
          {pendingPlans.map((plan) => (
            <ApprovalCard
              key={plan.id}
              plan={plan}
              ownerMfaVerified={ownerMfaVerified}
            />
          ))}
        </div>
      )}

      {recentApprovals.length > 0 && (
        <div className="table-wrap" style={{ marginTop: "1rem" }}>
          <table>
            <thead>
              <tr>
                <th>Decision</th>
                <th>Approver</th>
                <th>MFA</th>
                <th>Bound Plan Hash</th>
                <th>Note</th>
                <th>Decided</th>
              </tr>
            </thead>
            <tbody>
              {recentApprovals.map((a) => (
                <tr key={a.id}>
                  <td>
                    <span
                      className={`badge ${
                        a.decision === "approved"
                          ? "badge-ok"
                          : a.decision === "rejected"
                            ? "badge-deny"
                            : "badge-warn"
                      }`}
                    >
                      {a.decision}
                    </span>
                  </td>
                  <td className="mono">{a.approver_user_id}</td>
                  <td>{a.mfa_verified ? "verified" : "none"}</td>
                  <td className="mono">{a.bound_plan_hash.slice(0, 16)}…</td>
                  <td>{a.note ?? "—"}</td>
                  <td className="mono">{new Date(a.decided_at).toISOString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
