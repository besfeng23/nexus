"use client";

import { useState } from "react";
import type { WorkerReadinessFlags } from "@/lib/nexus-db";

interface WorkerReadinessCardProps {
  readiness: WorkerReadinessFlags;
}

const WORKER_ENDPOINTS = [
  "/api/worker/claim",
  "/api/worker/events",
  "/api/worker/complete",
] as const;

export function WorkerReadinessCard({ readiness }: WorkerReadinessCardProps) {
  const [copiedPath, setCopiedPath] = useState<string | null>(null);

  async function handleCopy(path: string) {
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      await navigator.clipboard.writeText(path);
      setCopiedPath(path);
    }
  }

  return (
    <section className="nexus-readiness-card" aria-label="Worker Readiness">
      <div className="nexus-readiness-header">
        <h3>Worker Readiness</h3>
        <span>Owner allowlist: {readiness.owner_allowlist_count}</span>
      </div>

      <ul className="nexus-readiness-flags">
        <li>
          Worker token:{" "}
          <strong>{readiness.worker_token_configured ? "configured" : "unset"}</strong>
        </li>
        <li>
          Runtime read token:{" "}
          <strong>{readiness.runtime_read_token_configured ? "configured" : "unset"}</strong>
        </li>
        <li>
          Auth config:{" "}
          <strong>{readiness.auth_configured ? "configured" : "unset"}</strong>
        </li>
      </ul>

      <div className="nexus-endpoint-list">
        {WORKER_ENDPOINTS.map((path) => (
          <button
            key={path}
            type="button"
            className="nexus-endpoint-btn"
            onClick={() => handleCopy(path)}
          >
            <code>{path}</code>
            <span>{copiedPath === path ? "Copied" : "Copy"}</span>
          </button>
        ))}
      </div>

      <p className="nexus-sso-note">
        Vercel SSO note: external workers must also send the Vercel Protection Bypass header when
        Authentication SSO is enabled.
      </p>
    </section>
  );
}
