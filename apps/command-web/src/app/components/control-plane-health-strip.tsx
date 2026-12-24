import type { ControlPlaneHealth } from "@/lib/nexus-db";

export interface ControlPlaneHealthStripProps {
  health: ControlPlaneHealth | null;
}

export function ControlPlaneHealthStrip({ health }: ControlPlaneHealthStripProps) {
  const isHealthy = health !== null && health.db_ok === true;

  return (
    <section
      className="nexus-health-strip"
      role="status"
      aria-label="Control Plane Health"
    >
      <div className="nexus-health-head">
        <span
          className={`nexus-health-badge ${isHealthy ? "nexus-health-ok" : "nexus-health-warn"}`}
        >
          {isHealthy ? "DB Healthy" : "DB Degraded"}
        </span>

        {health ? (
          <dl className="nexus-health-metrics">
            <div>
              <dt>RPCs</dt>
              <dd>{health.rpc_count}</dd>
            </div>
            <div>
              <dt>Workflows</dt>
              <dd>{health.workflow_count}</dd>
            </div>
            <div>
              <dt>Pending Plans</dt>
              <dd>{health.pending_plan_count}</dd>
            </div>
            <div>
              <dt>Active Leases</dt>
              <dd>{health.active_lease_count}</dd>
            </div>
          </dl>
        ) : (
          <p className="nexus-health-note">
            Health RPC unavailable — check service-role connectivity.
          </p>
        )}
      </div>
    </section>
  );
}
