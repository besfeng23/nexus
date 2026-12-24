"use client";

import { useActionState, useEffect, useState } from "react";
import {
  toggleWorkerKillSwitchAction,
  type ToggleKillSwitchState,
} from "@/app/actions/workflows";
import type { WorkerFleetStatus, WorkerHealth } from "@/lib/nexus-db";

interface WorkerHeartbeatPanelProps {
  fleet: WorkerFleetStatus | null;
  health?: WorkerHealth | null;
}

const INITIAL_STATE: ToggleKillSwitchState = { ok: false };
const STALE_MS = 15 * 60 * 1000;

function isWorkerFresh(
  lastSeenAt: string,
  nowMs: number | null,
  serverIsStale?: boolean
): boolean {
  if (serverIsStale === true) return false;
  if (nowMs === null) return serverIsStale === false;
  const ts = Date.parse(lastSeenAt);
  if (Number.isNaN(ts)) return false;
  return nowMs - ts <= STALE_MS;
}

export function WorkerHeartbeatPanel({ fleet, health }: WorkerHeartbeatPanelProps) {
  const [state, formAction, isPending] = useActionState(
    toggleWorkerKillSwitchAction,
    INITIAL_STATE
  );
  const [nowMs, setNowMs] = useState<number | null>(null);

  useEffect(() => {
    setNowMs(Date.now());
  }, [fleet, health]);

  const paused = health?.worker_pickup_paused ?? fleet?.worker_pickup_paused ?? false;
  const healthWorkers = health?.workers ?? [];
  const fleetWorkers = fleet?.workers ?? [];
  const workers =
    healthWorkers.length > 0
      ? healthWorkers
      : fleetWorkers.map((w) => ({
          ...w,
          age_seconds: null as number | null,
          is_stale: undefined as boolean | undefined,
        }));

  return (
    <section className="nexus-fleet-card" aria-label="Worker Heartbeat and Kill Switch">
      <div className="nexus-fleet-header">
        <div>
          <h3>Background Workers</h3>
          <p className="nexus-fleet-sub">
            Pickup state:{" "}
            <strong>{paused ? "PAUSED (Kill Switch ON)" : "ACTIVE"}</strong>
            {paused && fleet?.pause_reason ? ` — ${fleet.pause_reason}` : ""}
          </p>
        </div>

        <form action={formAction} className="nexus-killswitch-form">
          <input type="hidden" name="org_id" value={fleet?.org_id ?? health?.org_id ?? "mbanatao"} />
          <input type="hidden" name="paused" value={paused ? "false" : "true"} />
          {!paused ? (
            <input
              type="text"
              name="reason"
              placeholder="Optional pause reason"
              className="nexus-killswitch-input"
            />
          ) : null}
          <button
            type="submit"
            disabled={isPending}
            className={`nexus-killswitch-btn ${paused ? "nexus-btn-resume" : "nexus-btn-pause"}`}
          >
            {isPending
              ? "Updating..."
              : paused
                ? "Resume Worker Pickups"
                : "Pause All Workers"}
          </button>
        </form>
      </div>

      {health ? (
        <dl className="nexus-queue-strip" aria-label="Worker queue and lease metrics">
          <div className="nexus-queue-stat">
            <dt>Queue (Authorized)</dt>
            <dd>{health.queue_depth}</dd>
          </div>
          <div className="nexus-queue-stat">
            <dt>Active leases</dt>
            <dd>{health.active_leases}</dd>
          </div>
          <div className="nexus-queue-stat">
            <dt>Expired leases</dt>
            <dd>{health.expired_leases}</dd>
          </div>
          <div className="nexus-queue-stat">
            <dt>Budget paused</dt>
            <dd>{health.budget_paused_count}</dd>
          </div>
        </dl>
      ) : null}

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

      {workers.length === 0 ? (
        <p className="nexus-fleet-empty">
          No worker heartbeats recorded yet. Start <code>apps/worker/index.mjs</code> or run the
          GitHub Action to check in.
        </p>
      ) : (
        <ul className="nexus-fleet-list">
          {workers.map((w) => {
            const fresh = isWorkerFresh(w.last_seen_at, nowMs, w.is_stale);
            return (
              <li key={w.worker_id} className="nexus-fleet-row">
                <div>
                  <code>{w.worker_id}</code>{" "}
                  <span
                    className={`nexus-health-badge ${fresh ? "nexus-health-ok" : "nexus-health-warn"}`}
                  >
                    {fresh ? w.status : "stale"}
                  </span>
                </div>
                <div className="nexus-fleet-meta">
                  <span suppressHydrationWarning>
                    Last seen:{" "}
                    {nowMs === null
                      ? w.last_seen_at
                      : new Date(w.last_seen_at).toLocaleString()}
                  </span>
                  {w.active_workflow_id ? (
                    <span>
                      Job: <code>{w.active_workflow_id.slice(0, 8)}</code>
                    </span>
                  ) : null}
                  {w.last_error ? (
                    <span className="nexus-status-error">{w.last_error}</span>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
