import type { WorkerAlert } from "@/lib/nexus-db";

export function WorkerAlertBanner({ alerts }: { alerts: WorkerAlert[] }) {
  if (!Array.isArray(alerts) || alerts.length === 0) {
    return null;
  }

  return (
    <section
      className="nexus-alert-banner"
      role="status"
      aria-label="Runtime worker alerts"
    >
      <div className="nexus-alert-header">
        <span className="nexus-alert-title">
          Runtime Alerts ({alerts.length})
        </span>
      </div>
      <ul className="nexus-alert-list">
        {alerts.map((alert) => (
          <li
            key={alert.code}
            className={`nexus-alert-item nexus-alert-${alert.severity}`}
          >
            <span className="nexus-alert-code mono">{alert.code}</span>
            <span className="nexus-alert-count">×{alert.count}</span>
            <span className="nexus-alert-msg">{alert.message}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
