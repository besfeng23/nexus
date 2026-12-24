"use client";

import Link from "next/link";
import { PROJECT_FILTER_PILLS } from "@/lib/project-filter.mjs";

export function ProjectFilterBar({
  activeProject,
  todayUtcSpendUsd,
  todayUtcCalls,
}: {
  activeProject: string | null;
  todayUtcSpendUsd?: number | null;
  todayUtcCalls?: number | null;
}) {
  const spendText =
    typeof todayUtcSpendUsd === "number" && Number.isFinite(todayUtcSpendUsd)
      ? `$${todayUtcSpendUsd.toFixed(4)}`
      : null;

  const scopeParam = activeProject ? `project=${encodeURIComponent(activeProject)}&` : "";
  const exportJsonHref = `/api/audit/export?${scopeParam}days=30&format=json`;
  const exportCsvHref = `/api/audit/export?${scopeParam}days=30&format=csv`;

  return (
    <nav className="nexus-filter-strip" aria-label="Filter dashboard by project">
      <div className="nexus-filter-pills" role="tablist" aria-label="Projects">
        {PROJECT_FILTER_PILLS.map((pill) => {
          const isActive =
            pill.key === null ? activeProject === null : activeProject === pill.key;
          const href = pill.key ? `/?project=${encodeURIComponent(pill.key)}` : "/";
          return (
            <Link
              key={pill.label}
              href={href}
              role="tab"
              aria-selected={isActive}
              className={`nexus-filter-pill${isActive ? " nexus-filter-pill-active" : ""}`}
            >
              {pill.label}
            </Link>
          );
        })}
      </div>
      <div className="nexus-filter-actions">
        {spendText !== null && (
          <div className="nexus-filter-spend mono">
            Today (UTC): {spendText}
            {typeof todayUtcCalls === "number" ? ` · ${todayUtcCalls} call${todayUtcCalls === 1 ? "" : "s"}` : ""}
          </div>
        )}
        <div className="nexus-export-group" aria-label="Export sanitized audit bundle">
          <span className="nexus-export-label">Export Audit</span>
          <a
            href={exportJsonHref}
            className="nexus-export-link mono"
            download
          >
            JSON
          </a>
          <a
            href={exportCsvHref}
            className="nexus-export-link mono"
            download
          >
            CSV
          </a>
        </div>
      </div>
    </nav>
  );
}
