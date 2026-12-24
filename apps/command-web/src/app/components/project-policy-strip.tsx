"use client";

import type { ProjectRuntimePolicy } from "@/lib/nexus-db";

function formatProviders(providers: string[]): string {
  if (!providers || providers.length === 0) return "None";
  return providers
    .map((p) => {
      if (p === "google_gemini") return "Gemini 3.x";
      if (p === "openai") return "OpenAI";
      if (p === "anthropic") return "Anthropic";
      return p;
    })
    .join(" · ");
}

function projectLabel(key: string): string {
  if (key === "mcpmaster-pandoras-box") return "Pandora";
  if (key === "euroblend") return "Euroblend";
  if (key === "nomothea") return "Nomothea";
  return key;
}

export function ProjectPolicyStrip({
  policies,
  activeProject,
}: {
  policies: ProjectRuntimePolicy[];
  activeProject: string | null;
}) {
  if (!policies || policies.length === 0) return null;

  const visible = activeProject
    ? policies.filter((p) => p.project_key === activeProject)
    : policies;

  if (visible.length === 0) return null;

  return (
    <section
      className="nexus-policy-strip"
      aria-label="Project runtime policies"
    >
      {visible.map((policy) => (
        <div key={policy.project_key} className="nexus-policy-row">
          <span className="nexus-policy-name">{projectLabel(policy.project_key)}</span>
          <div className="nexus-meta-row">
            <span className="nexus-meta-chip mono">
              Cap ${Number(policy.daily_spend_cap_usd).toFixed(2)}/day
            </span>
            <span className="nexus-meta-chip mono">
              ${Number(policy.per_call_cap_usd).toFixed(2)}/call
            </span>
            <span className="nexus-meta-chip">
              {formatProviders(policy.allowed_providers)}
            </span>
            {policy.zdr_required && (
              <span className="nexus-meta-chip nexus-chip-zdr">ZDR</span>
            )}
            {policy.paused && (
              <span className="nexus-meta-chip nexus-chip-paused">Paused</span>
            )}
          </div>
        </div>
      ))}
    </section>
  );
}
