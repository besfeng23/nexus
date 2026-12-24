import { NextResponse } from "next/server";
import { fetchWorkerFleetStatus } from "@/lib/nexus-db";
import {
  getNexusRpcConfig,
  validateWorkerId,
  verifyWorkerBearer,
} from "@/lib/worker-auth";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export async function POST(request: Request) {
  const auth = verifyWorkerBearer(request);
  if (!auth.ok) {
    return NextResponse.json(
      { ok: false, error: auth.error },
      { status: auth.status, headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  }

  const db = getNexusRpcConfig();
  if (!db) {
    return NextResponse.json(
      { ok: false, error: "Nexus database environment variables are not set." },
      { status: 503, headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  }

  let body: { workerId?: unknown; leaseSeconds?: unknown; orgId?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return NextResponse.json(
      { ok: false, error: "Invalid JSON body." },
      { status: 400, headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  }

  const workerId = validateWorkerId(body.workerId);
  if (!workerId) {
    return NextResponse.json(
      { ok: false, error: "Invalid or missing workerId (3-80 safe chars)." },
      { status: 400, headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  }

  const leaseSecondsRaw = Number(body.leaseSeconds ?? 300);
  const leaseSeconds = Number.isFinite(leaseSecondsRaw)
    ? Math.min(Math.max(Math.trunc(leaseSecondsRaw), 30), 3600)
    : 300;
  const orgId =
    typeof body.orgId === "string" && body.orgId.trim()
      ? body.orgId.trim()
      : "mbanatao";

  try {
    const fleet = await fetchWorkerFleetStatus(orgId);
    if (fleet.worker_pickup_paused) {
      return NextResponse.json(
        { ok: true, paused: true, workflow: null },
        { status: 200, headers: { "Cache-Control": "no-store, max-age=0" } }
      );
    }
  } catch {
    return NextResponse.json(
      { ok: false, error: "kill_switch_check_failed" },
      { status: 502, headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  }

  const rpcRes = await fetch(
    `${db.url}/rest/v1/rpc/claim_next_authorized_workflow`,
    {
      method: "POST",
      headers: {
        apikey: db.key,
        Authorization: `Bearer ${db.key}`,
        "Content-Profile": "nexus",
        "Accept-Profile": "nexus",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        p_worker_id: workerId,
        p_lease_seconds: leaseSeconds,
        p_org_id: orgId,
      }),
      cache: "no-store",
    }
  );

  if (!rpcRes.ok) {
    return NextResponse.json(
      { ok: false, error: `Claim RPC failed (HTTP ${rpcRes.status}).` },
      { status: 502, headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  }

  const data = await rpcRes.json();
  return NextResponse.json(
    { ok: true, ...data },
    { status: 200, headers: { "Cache-Control": "no-store, max-age=0" } }
  );
}
