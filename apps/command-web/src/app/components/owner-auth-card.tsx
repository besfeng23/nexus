"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

export function OwnerSignInCard({
  statusMessage,
  isUnconfigured,
}: {
  statusMessage: string;
  isUnconfigured: boolean;
}) {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSignIn(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/auth/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password }),
      });
      const json = (await res.json()) as { ok?: boolean; message?: string };
      if (!res.ok || !json.ok) {
        setError(json.message ?? "Sign-in failed.");
        return;
      }
      setPassword("");
      router.refresh();
    } catch {
      setError("Network error while verifying session.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="section">
      <div className="card auth-card">
        <p className="nexus-eyebrow">Fail-Closed Owner Gate</p>
        <h2 className="section-title" style={{ marginBottom: "0.4rem" }}>
          Sign in to Pandora Command
        </h2>
        <p style={{ margin: "0 0 1rem", fontSize: "0.88rem", color: "#5c5347" }}>
          {statusMessage} Control-plane data and approval actions stay hidden
          until a verified owner session is active.
        </p>

        {!isUnconfigured && (
          <form onSubmit={handleSignIn} className="auth-form">
            <input
              type="email"
              className="approval-note"
              placeholder="Owner email (Tokyo Auth)"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              autoComplete="email"
              disabled={busy}
            />
            <input
              type="password"
              className="approval-note"
              placeholder="Password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              autoComplete="current-password"
              disabled={busy}
            />
            <button type="submit" className="btn-approve" disabled={busy}>
              {busy ? "Verifying…" : "Sign In"}
            </button>
          </form>
        )}

        {error && <div className="approval-feedback approval-err">{error}</div>}
      </div>
    </section>
  );
}

export function OwnerSignOutButton() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);

  async function handleSignOut() {
    setBusy(true);
    try {
      await fetch("/api/auth/session", { method: "DELETE" });
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <button
      type="button"
      className="btn-signout"
      onClick={handleSignOut}
      disabled={busy}
    >
      {busy ? "Signing out…" : "Sign Out"}
    </button>
  );
}
