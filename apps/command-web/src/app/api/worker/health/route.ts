import { createHash, timingSafeEqual } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { getOwnerSessionFromRequest } from "@/lib/owner-auth";
import { fetchWorkerAlerts, fetchWorkerHealth } from "@/lib/nexus-db";
import { classifyWorkerFleet } from "@/lib/memory-outbox.mjs";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "no-store, max-age=0" };

function isValidRuntimeReadToken(req: NextRequest): boolean {
  const expected = process.env.NEXUS_RUNTIME_READ_TOKEN?.trim() ?? "";
  if (!expected) return false;

  const authHeader = req.headers.get("authorization") ?? "";
  if (!authHeader.startsWith("Bearer ")) return false;
  const provided = authHeader.slice(7).trim();
  if (!provided) return false;

  const expectedDigest = createHash("sha256").update(expected, "utf8").digest();
  const providedDigest = createHash("sha256").update(provided, "utf8").digest();
  return timingSafeEqual(expectedDigest, providedDigest);
}

export async function GET(req: NextRequest) {
  const tokenAuthorized = isValidRuntimeReadToken(req);
  const ownerAuth = tokenAuthorized ? null : await getOwnerSessionFromRequest();

  if (!tokenAuthorized && (!ownerAuth || !ownerAuth.ok)) {
    return NextResponse.json(
      { ok: false, error: "unauthorized" },
      { status: 401, headers: NO_STORE }
    );
  }

  const [health, alerts] = await Promise.all([
    fetchWorkerHealth("mbanatao"),
    fetchWorkerAlerts(900).catch(() => []),
  ]);

  if (!health) {
    return NextResponse.json(
      { ok: false, error: "worker_health_unavailable" },
      { status: 503, headers: NO_STORE }
    );
  }

  // Phase 8: backup-tier classification (gha-nexus-worker-01). A stale backup is "info" while a primary is fresh.
  const fleet = classifyWorkerFleet(health.workers);

  return NextResponse.json(
    {
      ok: true,
      health: { ...health, workers: fleet.workers },
      fleet_status: fleet.fleet_status,
      primary_fresh: fleet.primary_fresh,
      alerts,
    },
    { status: 200, headers: NO_STORE }
  );
}
