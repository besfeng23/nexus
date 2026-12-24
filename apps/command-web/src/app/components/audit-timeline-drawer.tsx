"use client";

import { useState } from "react";
import type { AuditTimelineEntry, WorkflowCostSummary } from "@/lib/nexus-db";

interface AuditTimelineDrawerProps {
  workflowId: string;
  workflowTitle: string;
}

interface TimelineApiResponse {
  ok: boolean;
  error?: string;
  cost_summary?: WorkflowCostSummary;
  timeline?: AuditTimelineEntry[];
}

function shortSha(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length < 12) return null;
  return `${trimmed.slice(0, 8)}…${trimmed.slice(-4)}`;
}

export function AuditTimelineDrawer({ workflowId, workflowTitle }: AuditTimelineDrawerProps) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [costSummary, setCostSummary] = useState<WorkflowCostSummary | null>(null);
  const [timeline, setTimeline] = useState<AuditTimelineEntry[]>([]);

  async function loadTimeline() {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/workflows/${encodeURIComponent(workflowId)}/timeline`, {
        method: "GET",
        cache: "no-store",
      });
      const data = (await res.json()) as TimelineApiResponse;
      if (!res.ok || !data.ok) {
        setError(data.error || `http_${res.status}`);
        return;
      }
      setCostSummary(data.cost_summary ?? null);
      setTimeline(data.timeline ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "timeline_load_failed");
    } finally {
      setLoading(false);
    }
  }

  function handleToggle() {
    const next = !open;
    setOpen(next);
    if (next && timeline.length === 0 && !loading) {
      void loadTimeline();
    }
  }

  return (
    <div className="nexus-timeline-wrap">
      <button
        type="button"
        className="nexus-timeline-toggle"
        onClick={handleToggle}
      >
        {open ? "Hide Audit Timeline" : "Audit Timeline"}
      </button>

      {open ? (
        <div className="nexus-timeline-drawer" role="region" aria-label={`Audit timeline for ${workflowTitle}`}>
          <div className="nexus-timeline-header">
            <strong>{workflowTitle}</strong>
            <button type="button" onClick={() => void loadTimeline()} disabled={loading}>
              {loading ? "Refreshing..." : "Refresh"}
            </button>
          </div>

          {costSummary ? (
            <div className="nexus-cost-strip">
              <span>Steps: <strong>{costSummary.step_count}</strong></span>
              <span>Completed: <strong>{costSummary.completed_step_count}</strong></span>
              <span>Failed: <strong>{costSummary.failed_step_count}</strong></span>
              <span>Cost USD: <strong>{Number(costSummary.total_cost_usd).toFixed(4)}</strong></span>
              <span>Artifacts: <strong>{costSummary.artifact_count}</strong></span>
            </div>
          ) : null}

          {error ? (
            <p className="nexus-timeline-error" role="alert">
              {error}
            </p>
          ) : null}

          {!loading && !error && timeline.length === 0 ? (
            <p className="nexus-timeline-empty">No timeline entries recorded yet.</p>
          ) : null}

          {timeline.length > 0 ? (
            <div className="nexus-timeline-table-wrap">
              <table className="nexus-timeline-table">
                <thead>
                  <tr>
                    <th>When</th>
                    <th>Source</th>
                    <th>Event</th>
                    <th>Actor</th>
                    <th>SHA-256</th>
                  </tr>
                </thead>
                <tbody>
                  {timeline.map((entry, idx) => {
                    const detail = entry.detail ?? {};
                    const hashBadge =
                      shortSha(detail.plan_hash) ??
                      shortSha(detail.bound_plan_hash) ??
                      shortSha(detail.content_sha256);

                    return (
                      <tr key={`${entry.source_table}-${entry.record_id}-${entry.event_label}-${idx}`}>
                        <td>
                          {entry.occurred_at
                            ? new Date(entry.occurred_at).toLocaleString()
                            : "—"}
                        </td>
                        <td><code>{entry.source_table}</code></td>
                        <td>{entry.event_label}</td>
                        <td>{entry.actor ?? "—"}</td>
                        <td>{hashBadge ? <code>{hashBadge}</code> : "—"}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
