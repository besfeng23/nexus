"use client";

import { useActionState, useEffect, useMemo, useState } from "react";
import { submitConstitutionVersion } from "@/app/actions/constitution";
import type {
  ConstitutionActionResult,
  NexusConstitution,
} from "@/lib/nexus-db";

const LOCKED_INVARIANTS = [
  "fail_closed_on_pdp_unavailable",
  "forbid_self_approval",
  "forbid_raw_secrets_in_prompts",
  "forbid_aws_connectors",
  "require_plan_hash_binding",
] as const;

function bumpPatch(version: string | undefined): string {
  if (!version) return "1.0.0";
  const parts = version.split(".").map((n) => Number(n));
  if (parts.length !== 3 || parts.some((n) => Number.isNaN(n))) return "1.0.1";
  return `${parts[0]}.${parts[1]}.${parts[2] + 1}`;
}

async function computeSha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function ConstitutionEditor({
  activeConstitution,
  versions,
  ownerMfaVerified,
}: {
  activeConstitution: NexusConstitution | null;
  versions: NexusConstitution[];
  ownerMfaVerified: boolean;
}) {
  const baseYaml = activeConstitution?.content_yaml ?? "";
  const [version, setVersion] = useState(bumpPatch(activeConstitution?.version));
  const [yaml, setYaml] = useState(baseYaml);
  const [previewHash, setPreviewHash] = useState(
    activeConstitution?.content_sha256 ?? ""
  );

  const [state, formAction, isPending] = useActionState<
    ConstitutionActionResult | null,
    FormData
  >(submitConstitutionVersion, null);

  useEffect(() => {
    let cancelled = false;
    const normalized = yaml.replace(/\r\n/g, "\n").trim();
    if (!normalized) {
      setPreviewHash("");
      return;
    }
    computeSha256Hex(normalized)
      .then((h) => {
        if (!cancelled) setPreviewHash(h);
      })
      .catch(() => {
        if (!cancelled) setPreviewHash("");
      });
    return () => {
      cancelled = true;
    };
  }, [yaml]);

  const invariantStatus = useMemo(
    () =>
      LOCKED_INVARIANTS.map((inv) => ({
        name: inv,
        present: yaml.includes(inv),
      })),
    [yaml]
  );

  const allInvariantsPresent = invariantStatus.every((i) => i.present);
  const changed =
    yaml.replace(/\r\n/g, "\n").trim() !==
    baseYaml.replace(/\r\n/g, "\n").trim();

  const lineDiffHint = useMemo(() => {
    const oldLines = baseYaml.replace(/\r\n/g, "\n").split("\n");
    const newLines = yaml.replace(/\r\n/g, "\n").split("\n");
    const oldSet = new Set(oldLines);
    const newSet = new Set(newLines);
    const added = newLines.filter((l) => l.trim() && !oldSet.has(l)).length;
    const removed = oldLines.filter((l) => l.trim() && !newSet.has(l)).length;
    return { added, removed };
  }, [baseYaml, yaml]);

  const submitDisabled =
    isPending || !ownerMfaVerified || !allInvariantsPresent || !changed;

  return (
    <div className="card" style={{ marginBottom: "1rem" }}>
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          justifyContent: "space-between",
          gap: "0.5rem",
          alignItems: "center",
        }}
      >
        <div className="meta-row" style={{ marginTop: 0 }}>
          <span className="badge badge-ok">
            Active: v{activeConstitution?.version ?? "none"}
          </span>
          {activeConstitution?.activated_by && (
            <span className="badge">
              Activated by {activeConstitution.activated_by}
            </span>
          )}
          <span className={`badge ${ownerMfaVerified ? "badge-ok" : "badge-warn"}`}>
            {ownerMfaVerified ? "AAL2 Ready" : "Requires AAL2 TOTP"}
          </span>
        </div>
        <span className="mono">
          diff: +{lineDiffHint.added} / -{lineDiffHint.removed} lines
        </span>
      </div>

      {activeConstitution && (
        <div className="mono" style={{ marginTop: "0.45rem" }}>
          active_sha256: {activeConstitution.content_sha256}
        </div>
      )}

      <div className="invariants-grid">
        {invariantStatus.map((item) => (
          <div
            key={item.name}
            className={`invariant-chip ${
              item.present ? "invariant-ok" : "invariant-missing"
            }`}
          >
            {item.present ? "✓" : "✕"} <code>{item.name}</code>
          </div>
        ))}
      </div>

      <form action={formAction} style={{ marginTop: "0.9rem" }}>
        <input
          type="hidden"
          name="orgId"
          value={activeConstitution?.org_id ?? "mbanatao"}
        />
        <input
          type="hidden"
          name="parentVersionId"
          value={activeConstitution?.id ?? ""}
        />

        <div className="const-row">
          <label className="const-label">
            New Version (semver)
            <input
              type="text"
              name="version"
              className="approval-note mono"
              value={version}
              onChange={(e) => setVersion(e.target.value)}
              pattern="\d+\.\d+\.\d+"
              required
              disabled={isPending}
            />
          </label>
          <div className="const-hash-box">
            <div className="kpi-label">Live Draft SHA-256</div>
            <div className="mono">{previewHash || "—"}</div>
          </div>
        </div>

        <label className="const-label" style={{ marginTop: "0.7rem" }}>
          Global Instructions / Constitution YAML
          <textarea
            name="contentYaml"
            className="const-textarea"
            rows={12}
            value={yaml}
            onChange={(e) => setYaml(e.target.value)}
            disabled={isPending}
          />
        </label>

        <div className="approval-actions">
          <button
            type="submit"
            className="btn-approve"
            disabled={submitDisabled}
          >
            {isPending
              ? "Activating…"
              : "Activate New Version (Requires AAL2 TOTP)"}
          </button>
          <button
            type="button"
            className="btn-signout"
            onClick={() => {
              setYaml(baseYaml);
              setVersion(bumpPatch(activeConstitution?.version));
            }}
            disabled={isPending || !changed}
          >
            Reset Draft
          </button>
        </div>
      </form>

      {!ownerMfaVerified && (
        <div className="approval-feedback approval-err">
          Upgrade your session to AAL2 TOTP above to activate a new Constitution
          version.
        </div>
      )}

      {!allInvariantsPresent && (
        <div className="approval-feedback approval-err">
          One or more locked safety invariants are missing from your draft.
          Restore them before activating.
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

      {versions.length > 0 && (
        <div className="table-wrap" style={{ marginTop: "1rem" }}>
          <table>
            <thead>
              <tr>
                <th>Version</th>
                <th>Status</th>
                <th>SHA-256</th>
                <th>Activated By</th>
                <th>Activated</th>
              </tr>
            </thead>
            <tbody>
              {versions.map((v) => (
                <tr key={v.id}>
                  <td className="mono">v{v.version}</td>
                  <td>
                    <span
                      className={`badge ${
                        v.status === "active" ? "badge-ok" : "badge-warn"
                      }`}
                    >
                      {v.status}
                    </span>
                  </td>
                  <td className="mono">{v.content_sha256.slice(0, 16)}…</td>
                  <td className="mono">{v.activated_by ?? "—"}</td>
                  <td className="mono">
                    {v.activated_at
                      ? new Date(v.activated_at).toISOString()
                      : "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
