export default function CommandHomePage() {
  return (
    <main style={{ maxWidth: 960, margin: "0 auto", padding: "32px 20px" }}>
      <header style={{ borderBottom: "1px solid var(--nexus-border)", paddingBottom: 20, marginBottom: 28 }}>
        <p style={{ margin: 0, fontSize: 12, letterSpacing: "0.08em", textTransform: "uppercase", color: "var(--nexus-olive-gold)" }}>
          Nexus Control Plane
        </p>
        <h1 style={{ margin: "6px 0 8px", fontSize: 32 }}>Pandora Command</h1>
        <p style={{ margin: 0, fontSize: 15, opacity: 0.8 }}>
          Hash-bound approvals, constitution governance, and live workflow state.
        </p>
      </header>

      <section style={{ background: "var(--nexus-stone)", border: "1px solid var(--nexus-border)", borderRadius: 10, padding: 20 }}>
        <h2 style={{ margin: "0 0 8px", fontSize: 20 }}>Approval Inbox</h2>
        <p style={{ margin: 0, fontSize: 14, opacity: 0.85 }}>
          Sydney schema <code className="mono">nexus</code> (13 tables, <code className="mono">FORCE RLS</code>) is live.
          Wire Supabase env vars to stream live rows from{" "}
          <code className="mono">nexus.execution_plans</code> and{" "}
          <code className="mono">nexus.approvals</code>.
        </p>
      </section>
    </main>
  );
}
