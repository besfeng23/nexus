"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

interface EnrollmentData {
  factorId: string;
  qrCode: string;
  secret: string;
}

export function OwnerMfaCard({
  mfaVerified,
  aal,
  hasVerifiedTotp,
  totpFactorId,
}: {
  mfaVerified: boolean;
  aal: string | null;
  hasVerifiedTotp: boolean;
  totpFactorId: string | null;
}) {
  const router = useRouter();
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [enrollment, setEnrollment] = useState<EnrollmentData | null>(null);

  if (mfaVerified) {
    return (
      <div className="mfa-banner mfa-verified">
        <div>
          <strong>MFA Status: AAL2 Verified</strong>{" "}
          <span className="badge badge-ok" style={{ marginLeft: "0.4rem" }}>
            {aal ?? "aal2"}
          </span>
          <div style={{ fontSize: "0.82rem", color: "#5c5347", marginTop: "0.2rem" }}>
            Constitution activations and MFA-gated approvals are unlocked for
            this session.
          </div>
        </div>
      </div>
    );
  }

  async function handleEnroll() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/auth/mfa", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "enroll" }),
      });
      const json = (await res.json()) as {
        ok?: boolean;
        factorId?: string;
        qrCode?: string;
        secret?: string;
        message?: string;
      };
      if (!res.ok || !json.ok || !json.factorId || !json.qrCode || !json.secret) {
        setError(json.message ?? "Could not start TOTP enrollment.");
        return;
      }
      setEnrollment({
        factorId: json.factorId,
        qrCode: json.qrCode,
        secret: json.secret,
      });
      setCode("");
    } catch {
      setError("Network error while starting MFA enrollment.");
    } finally {
      setBusy(false);
    }
  }

  async function handleVerify(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    const isConfirm = Boolean(enrollment?.factorId);
    try {
      const res = await fetch("/api/auth/mfa", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: isConfirm ? "confirm" : "verify",
          factorId: isConfirm ? enrollment?.factorId : totpFactorId,
          code,
        }),
      });
      const json = (await res.json()) as { ok?: boolean; message?: string };
      if (!res.ok || !json.ok) {
        setError(json.message ?? "TOTP verification failed.");
        return;
      }
      setCode("");
      setEnrollment(null);
      setNotice("Session upgraded to AAL2.");
      router.refresh();
    } catch {
      setError("Network error while verifying TOTP code.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="mfa-banner mfa-pending">
      <div style={{ flex: "1 1 280px" }}>
        <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
          <strong>Session Level: {aal ?? "aal1"} (Step-Up Required)</strong>
          <span className="badge badge-warn">AAL1</span>
        </div>
        <p style={{ margin: "0.3rem 0 0", fontSize: "0.84rem", color: "#5c5347" }}>
          {hasVerifiedTotp
            ? "Enter the 6-digit code from your authenticator app to upgrade this session to AAL2."
            : "No verified TOTP authenticator is enrolled yet. Enroll one now to unlock Constitution activation and MFA-gated approvals."}
        </p>

        {!hasVerifiedTotp && !enrollment && (
          <div style={{ marginTop: "0.75rem" }}>
            <button
              type="button"
              className="btn-approve"
              onClick={handleEnroll}
              disabled={busy}
            >
              {busy ? "Generating QR…" : "Enroll Authenticator App (TOTP)"}
            </button>
          </div>
        )}

        {enrollment && (
          <div className="mfa-enroll-box">
            <img
              src={enrollment.qrCode}
              alt="Scan this QR code in your authenticator app"
              width={168}
              height={168}
              className="mfa-qr"
            />
            <div>
              <div style={{ fontSize: "0.82rem", marginBottom: "0.35rem" }}>
                Scan with Google Authenticator, 1Password, or Authy, or enter
                this setup key manually:
              </div>
              <div className="mono">{enrollment.secret}</div>
            </div>
          </div>
        )}

        {(hasVerifiedTotp || enrollment) && (
          <form onSubmit={handleVerify} className="mfa-form">
            <input
              type="text"
              inputMode="numeric"
              pattern="[0-9]{6}"
              maxLength={6}
              className="approval-note mfa-code-input"
              placeholder="6-digit code"
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
              required
              disabled={busy}
            />
            <button type="submit" className="btn-approve" disabled={busy || code.length !== 6}>
              {busy
                ? "Verifying…"
                : enrollment
                  ? "Confirm & Upgrade to AAL2"
                  : "Verify TOTP (Upgrade to AAL2)"}
            </button>
          </form>
        )}

        {error && <div className="approval-feedback approval-err">{error}</div>}
        {notice && <div className="approval-feedback approval-ok">{notice}</div>}
      </div>
    </section>
  );
}
