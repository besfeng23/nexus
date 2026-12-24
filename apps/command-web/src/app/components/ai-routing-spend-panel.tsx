"use client";

import { useActionState } from "react";
import {
  resumeBudgetPausedWorkflowAction,
  updateSpendRoutingControlsAction,
  type SpendActionState,
} from "@/app/actions/spend";
import type { NexusProviderKey, NexusTier, SpendRoutingOverview } from "@/lib/nexus-db";

interface AiRoutingSpendPanelProps {
  overview: SpendRoutingOverview | null;
  ownerMfaVerified: boolean;
}

const INITIAL: SpendActionState = { ok: false };
const PROVIDERS: NexusProviderKey[] = ["google_gemini", "openai", "anthropic"];
const PROVIDER_LABEL: Record<NexusProviderKey, string> = {
  google_gemini: "Gemini",
  openai: "OpenAI",
  anthropic: "Claude",
};
const TIERS: NexusTier[] = ["fast", "balanced", "heavy"];
const DEFAULT_MODELS: Record<NexusProviderKey, string> = {
  google_gemini: "gemini-3.5-flash-lite",
  openai: "gpt-4.1",
  anthropic: "claude-sonnet-5-6",
};

function usd(value: unknown): string {
  const n = Number(value ?? 0);
  return "$" + (Number.isFinite(n) ? n : 0).toFixed(4);
}

function ResumeButton({ workflowId, disabled }: { workflowId: string; disabled: boolean }) {
  const [state, formAction, pending] = useActionState(resumeBudgetPausedWorkflowAction, INITIAL);
  return (
    <form action={formAction} className="nexus-spend-resume-form">
      <input type="hidden" name="workflow_id" value={workflowId} />
      <button type="submit" className="nexus-killswitch-btn nexus-btn-resume" disabled={pending || disabled}>
        {pending ? "Resuming..." : "Resume"}
      </button>
      {state.error ? (
        <span className="nexus-status-error" role="alert">
          {state.error}
        </span>
      ) : null}
      {state.message ? (
        <span className="nexus-status-banner" role="status">
          {state.message}
        </span>
      ) : null}
    </form>
  );
}

export function AiRoutingSpendPanel({ overview, ownerMfaVerified }: AiRoutingSpendPanelProps) {
  const [state, formAction, pending] = useActionState(updateSpendRoutingControlsAction, INITIAL);

  if (!overview) {
    return (
      <section className="nexus-spend-card" aria-label="AI Routing and Spend Controls">
        <div className="nexus-fleet-header">
          <h3>AI Routing &amp; Spend Controls</h3>
        </div>
        <p className="nexus-fleet-empty">
          Spend controls are not available yet. Apply <code>sql/010_phase3_routing_spend_controls.sql</code> to enable
          this panel.
        </p>
      </section>
    );
  }

  const c = overview.controls;
  const maxDaily = Number(c.max_daily_spend_usd) || 0;
  const today = Number(overview.today_spend_usd) || 0;
  const pct = maxDaily > 0 ? Math.min(100, (today / maxDaily) * 100) : 0;
  const level = pct >= 100 ? "deny" : pct >= 80 ? "warn" : "ok";

  return (
    <section className="nexus-spend-card" aria-label="AI Routing and Spend Controls">
      <div className="nexus-fleet-header">
        <div>
          <h3>AI Routing &amp; Spend Controls</h3>
          <p className="nexus-fleet-sub">
            Day boundary: UTC {overview.spend_date_utc}
            {c.worker_pickup_paused ? " · Worker kill switch ON" : ""}
            {c.spend_paused ? " · AI spend paused" : ""}
          </p>
        </div>
        <span className={"nexus-health-badge " + (level === "ok" ? "nexus-health-ok" : "nexus-health-warn")}>
          {usd(today)} / {usd(maxDaily)} today
        </span>
      </div>

      <div
        className="nexus-spend-bar"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(pct)}
        aria-label="Today's AI spend versus daily cap"
      >
        <div className={"nexus-spend-bar-fill nexus-spend-" + level} style={{ width: pct.toFixed(1) + "%" }} />
      </div>

      <dl className="nexus-spend-providers">
        {PROVIDERS.map((p) => {
          const row = overview.by_provider?.[p];
          return (
            <div key={p} className="nexus-spend-provider">
              <dt>{PROVIDER_LABEL[p]}</dt>
              <dd>
                {usd(row?.spend_usd)} <span className="nexus-spend-calls">· {row?.call_count ?? 0} calls</span>
              </dd>
            </div>
          );
        })}
      </dl>

      <h4 className="nexus-spend-subtitle">Recent failovers &amp; provider errors</h4>
      {overview.recent_events.length === 0 ? (
        <p className="nexus-fleet-empty">No failovers or provider errors recorded.</p>
      ) : (
        <ul className="nexus-fleet-list">
          {overview.recent_events.map((e) => (
            <li key={e.id} className="nexus-fleet-row">
              <div>
                <code>{e.status}</code>{" "}
                <span className="nexus-fleet-meta">
                  {e.provider_key ?? "-"}
                  {e.model_id ? ":" + e.model_id : ""} · {e.tier} · step {e.step_index}
                  {e.attempt_no ? " · attempt " + e.attempt_no : ""}
                </span>
              </div>
              <div className="nexus-fleet-meta">
                <span suppressHydrationWarning>{new Date(e.created_at).toISOString().replace("T", " ").slice(0, 19)} UTC</span>
                {e.http_status ? <span>HTTP {e.http_status}</span> : null}
                {e.failover_reason ? <span>{e.failover_reason}</span> : null}
                <span>
                  Job <code>{e.workflow_id.slice(0, 8)}</code>
                </span>
              </div>
            </li>
          ))}
        </ul>
      )}

      <h4 className="nexus-spend-subtitle">Budget-paused workflows</h4>
      {overview.budget_paused_workflows.length === 0 ? (
        <p className="nexus-fleet-empty">No workflows paused by a budget cap.</p>
      ) : (
        <ul className="nexus-fleet-list">
          {overview.budget_paused_workflows.map((w) => (
            <li key={w.workflow_id} className="nexus-fleet-row">
              <div>
                <strong>{w.title}</strong>{" "}
                <span className="nexus-fleet-meta">
                  {usd(w.spend_usd)} · {w.last_error_code ?? "budget_cap"}
                </span>
              </div>
              <ResumeButton workflowId={w.workflow_id} disabled={!ownerMfaVerified} />
            </li>
          ))}
        </ul>
      )}

      <h4 className="nexus-spend-subtitle">Update caps &amp; provider order</h4>
      {!ownerMfaVerified ? (
        <p className="nexus-spend-mfa-note">Verify MFA (AAL2 TOTP) above to change these settings or resume jobs.</p>
      ) : null}
      <form action={formAction} className="nexus-spend-form">
        <input type="hidden" name="org_id" value={overview.org_id} />
        <label className="nexus-spend-field">
          <span>Max daily spend (USD)</span>
          <input
            type="number"
            step="0.000001"
            min="0.000001"
            name="max_daily_spend_usd"
            defaultValue={Number(c.max_daily_spend_usd)}
            className="nexus-killswitch-input"
            required
          />
        </label>
        <label className="nexus-spend-field">
          <span>Max workflow spend (USD)</span>
          <input
            type="number"
            step="0.000001"
            min="0.000001"
            name="max_workflow_spend_usd"
            defaultValue={Number(c.max_workflow_spend_usd)}
            className="nexus-killswitch-input"
            required
          />
        </label>
        <label className="nexus-spend-field">
          <span>Max step retries (1-10)</span>
          <input
            type="number"
            step="1"
            min="1"
            max="10"
            name="max_step_retries"
            defaultValue={Number(c.max_step_retries)}
            className="nexus-killswitch-input"
            required
          />
        </label>

        {TIERS.map((tier) => {
          const chain = c.routing_chains?.[tier] ?? [];
          const ordered = [
            ...chain.map((e) => e.provider),
            ...PROVIDERS.filter((p) => !chain.some((e) => e.provider === p)),
          ];
          return (
            <fieldset key={tier} className="nexus-spend-tier">
              <legend>{tier} provider order</legend>
              <input
                type="text"
                name={"order_" + tier}
                defaultValue={ordered.join(",")}
                className="nexus-killswitch-input nexus-spend-order-input"
                aria-label={tier + " provider order, comma separated"}
              />
              <ol className="nexus-spend-order">
                {ordered.map((p) => {
                  const existing = chain.find((e) => e.provider === p);
                  return (
                    <li key={p}>
                      <span>{PROVIDER_LABEL[p]}</span>
                      <input
                        type="text"
                        name={"model_" + tier + "_" + p}
                        defaultValue={existing?.model ?? DEFAULT_MODELS[p]}
                        className="nexus-killswitch-input"
                        aria-label={tier + " model for " + PROVIDER_LABEL[p]}
                      />
                    </li>
                  );
                })}
              </ol>
            </fieldset>
          );
        })}

        <button type="submit" className="nexus-killswitch-btn nexus-btn-resume" disabled={pending || !ownerMfaVerified}>
          {pending ? "Saving..." : "Save Spend & Routing Controls"}
        </button>
      </form>
      {state.message ? (
        <p className="nexus-status-banner" role="status">
          {state.message}
        </p>
      ) : null}
      {state.error ? (
        <p className="nexus-status-error" role="alert">
          {state.error}
        </p>
      ) : null}
    </section>
  );
}
